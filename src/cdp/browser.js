import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { CdpConnection } from './connection.js';
import { CdpPage } from './page.js';
import { explainLaunchError } from '../yandex.js';
import { sleep } from '../utils.js';

const PERMISSION_MAP = {
  geolocation: 'geolocation',
  notifications: 'notifications',
  'clipboard-read': 'clipboardReadWrite',
  'clipboard-write': 'clipboardSanitizedWrite',
  camera: 'videoCapture',
  microphone: 'audioCapture',
  midi: 'midi',
  'midi-sysex': 'midiSysex',
  'background-sync': 'backgroundSync',
  'payment-handler': 'paymentHandler',
  accelerometer: 'sensors',
  gyroscope: 'sensors',
  magnetometer: 'sensors',
  'ambient-light-sensor': 'sensors',
  'accessibility-events': 'accessibilityEvents',
  'idle-detection': 'idleDetection',
  'periodic-background-sync': 'periodicBackgroundSync',
  bluetooth: 'bluetooth',
  nfc: 'nfc',
};

function normalizeCookie(cookie) {
  const out = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
  };
  if (cookie.expires !== undefined) out.expires = cookie.expires;
  out.httpOnly = Boolean(cookie.httpOnly);
  out.secure = Boolean(cookie.secure);
  if (cookie.sameSite) out.sameSite = cookie.sameSite;
  if (cookie.session !== undefined) out.session = Boolean(cookie.session);
  return out;
}

function cookieParam(cookie) {
  const out = { name: String(cookie.name), value: String(cookie.value) };
  const copy = ['url', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'priority', 'sameParty', 'sourceScheme', 'sourcePort'];
  for (const key of copy) {
    if (cookie[key] !== undefined) out[key] = cookie[key];
  }
  if (out.url === undefined && !out.domain) {
    throw new Error(`Cookie "${cookie.name}" needs either "url" or "domain"`);
  }
  if (cookie.expires === -1) out.expires = -1;
  return out;
}

/**
 * Owns one Yandex Browser process (launched by us) or a CDP attachment to an
 * externally started Yandex Browser. Tracks page targets, downloads, cookies,
 * tracing and shutdown.
 */
export class CdpBrowser extends EventEmitter {
  constructor({ config, executablePath, mode, owned, connection, child, userDataDir, tempProfile, applyViewport }) {
    super();
    this.config = config;
    this.executablePath = executablePath;
    this.mode = mode; // isolated | persistent | cdp
    this.owned = owned;
    this.connection = connection;
    this.child = child || null;
    this.userDataDir = userDataDir || null;
    this.tempProfile = tempProfile || false;
    this.applyViewport = applyViewport;
    this.browserContextId = null;
    this.versionInfo = null;

    this._closed = false;
    this._pages = [];
    this._pagesByTarget = new Map();
    this._pagesBySession = new Map();
    this._attaching = new Map();

    this.initScripts = [];
    for (const scriptPath of config.initScripts || []) {
      this.initScripts.push(fs.readFileSync(scriptPath, 'utf8'));
    }
    this.storageOrigins = [];
    this._rawStorageState = null;

    this.downloads = [];
    this.lastDownloadAt = 0;

    this._traceChunks = [];
    this._traceComplete = null;

    connection.on('event', (message) => this._onBrowserEvent(message));
    connection.on('disconnected', () => this._handleDisconnected());

    this._childExitPromise = null;
    if (child) {
      this._childExitPromise = new Promise((resolve) => child.once('exit', () => resolve(true)));
      child.on('exit', (code, signal) => {
        if (this._closing) return;
        this.log('browser process exited', { code, signal });
        this._handleDisconnected();
      });
      // Synchronous safety net: if this Node process exits while the browser we
      // spawned is still alive (shutdown race, hard exit, uncaught error),
      // kill it on the way out so no orphan survives.
      this._exitHook = () => {
        if (this._closed || this.child.exitCode !== null || this.child.signalCode !== null) return;
        try {
          this.child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      };
      process.once('exit', this._exitHook);
    }
  }

  log(...args) {
    if (this.config.debug) console.error('[yandex-mcp:browser]', ...args);
  }

  /* ------------------------------------------------------------------ */
  /*                          create / connect                          */
  /* ------------------------------------------------------------------ */

  static async create({ config, executablePath }) {
    const mode = config.cdpEndpoint ? 'cdp' : config.userDataDir ? 'persistent' : 'isolated';
    if (mode === 'cdp') return await CdpBrowser.connect(config);
    return await CdpBrowser.launch({ config, executablePath, mode });
  }

  static _browserArgs(config, { headless, userDataDir, applyViewport }) {
    const width = config.viewport?.width || 1280;
    const height = config.viewport?.height || 720;
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-breakpad',
      '--disable-client-side-phishing-detection',
      '--disable-component-extensions-with-background-pages',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-popup-blocking',
      '--disable-prompt-on-repost',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-service-autorun',
      '--password-store=basic',
      '--use-mock-keychain',
      '--remote-allow-origins=*',
      '--disable-search-engine-choice-screen',
      '--disable-features=Translate,MediaRouter,OptimizationHints,AcceptCHFrame,AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,GlobalMediaControls,PaintHolding',
      `--window-size=${width},${height}`,
    ];
    if (headless) {
      // Yandex 23.3 (Chromium 110) does not exit on Browser.close with
      // --headless=new; the classic --headless mode shuts down cleanly.
      args.push('--headless', '--hide-scrollbars', '--mute-audio');
    }
    if (config.chromiumSandbox === false) args.push('--no-sandbox');
    if (config.proxyServer) {
      args.push(`--proxy-server=${config.proxyServer}`);
      if (config.proxyBypass) args.push(`--proxy-bypass-list=${config.proxyBypass}`);
    }
    if (config.profileDirectory) args.push(`--profile-directory=${config.profileDirectory}`);
    return args;
  }

  static async launch({ config, executablePath, mode }) {
    let userDataDir = config.userDataDir || null;
    let tempProfile = false;
    if (!userDataDir) {
      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yandex-mcp-profile-'));
      tempProfile = true;
    } else {
      fs.mkdirSync(userDataDir, { recursive: true });
    }
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    try {
      fs.rmSync(portFile, { force: true });
    } catch {
      /* ignore */
    }

    const applyViewport = true;
    const args = CdpBrowser._browserArgs(config, {
      headless: config.headless,
      userDataDir,
      applyViewport,
    });
    // Unique marker for diagnostics and test cleanup (never used for killing:
    // we own the child process handle directly).
    const marker = `--yandex-mcp-instance=${crypto.randomBytes(8).toString('hex')}`;
    args.push(marker);
    CdpBrowser._appendUserArgs(args, config, executablePath);

    // Own process group so a stuck browser can be killed as a whole on close.
    const child = spawn(executablePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
      if (config.debug) process.stderr.write(`[yandex] ${chunk}`);
    });

    let exited = null;
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });

    const deadline = Date.now() + 25000;
    let port;
    let wsPath;
    while (Date.now() < deadline) {
      if (exited) {
        throw explainLaunchError(
          new Error(
            `Yandex Browser exited during startup (code=${exited.code}, signal=${exited.signal}): ${stderrTail.trim().slice(-800)}`
          ),
          config
        );
      }
      if (fs.existsSync(portFile)) {
        try {
          const lines = fs.readFileSync(portFile, 'utf8').trim().split('\n');
          port = Number(lines[0]);
          wsPath = lines[1];
          if (port > 0 && wsPath) break;
        } catch {
          /* file still being written */
        }
      }
      await sleep(50);
    }
    if (!port || !wsPath) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      throw explainLaunchError(
        new Error(`Timed out waiting for Yandex Browser to open a CDP port. ${stderrTail.trim().slice(-800)}`),
        config
      );
    }

    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
    let connection;
    try {
      connection = await CdpConnection.connect(wsUrl, { timeout: 15000 });
    } catch (error) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      throw explainLaunchError(error, config);
    }

    const browser = new CdpBrowser({
      config,
      executablePath,
      mode,
      owned: true,
      connection,
      child,
      userDataDir,
      tempProfile,
      applyViewport,
    });
    await browser._initialize();
    return browser;
  }

  static _appendUserArgs(args, config, executablePath) {
    // Reserved for config-driven extra args (none currently); kept separate
    // so launch flags stay easy to audit.
    void args;
    void config;
    void executablePath;
  }

  static async connect(config) {
    const endpoint = String(config.cdpEndpoint);
    let wsUrl = endpoint;
    if (!endpoint.startsWith('ws://') && !endpoint.startsWith('wss://')) {
      const url = new URL(endpoint);
      url.pathname = '/json/version';
      let response;
      try {
        response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      } catch (error) {
        throw new Error(
          `Could not reach Yandex Browser at ${endpoint}: ${error?.message || error}\n` +
            'Start Yandex with a debugging port first, for example:\n' +
            '  /Applications/Yandex.app/Contents/MacOS/Yandex --remote-debugging-port=9222 --user-data-dir=/tmp/yandex-cdp &\n' +
            'or run scripts/launch-yandex-cdp.sh (see README).'
        );
      }
      if (!response.ok) {
        throw new Error(`Could not reach Yandex Browser at ${endpoint}: HTTP ${response.status}`);
      }
      const info = await response.json();
      wsUrl = info.webSocketDebuggerUrl;
      if (!wsUrl) throw new Error(`No webSocketDebuggerUrl returned by ${endpoint}/json/version`);
    }

    let connection;
    try {
      connection = await CdpConnection.connect(wsUrl, { timeout: 15000 });
    } catch (error) {
      throw new Error(
        `Could not connect to Yandex Browser CDP at ${wsUrl}: ${error?.message || error}\n` +
          'Make sure Yandex is running with --remote-debugging-port=9222.'
      );
    }

    const browser = new CdpBrowser({
      config,
      executablePath: null,
      mode: 'cdp',
      owned: false,
      connection,
      child: null,
      userDataDir: config.userDataDir || null,
      tempProfile: false,
      applyViewport: Boolean(config.viewport),
    });
    await browser._initialize();
    return browser;
  }

  async _initialize() {
    this.versionInfo = await this.send('Browser.getVersion').catch(() => null);

    if (this.mode === 'cdp' && this.config.isolated) {
      const created = await this.send('Target.createBrowserContext').catch((error) => {
        this.log('createBrowserContext failed:', error.message);
        return null;
      });
      if (created?.browserContextId) this.browserContextId = created.browserContextId;
    }

    // Download behaviour: save into our output directory.
    try {
      fs.mkdirSync(this.config.outputDir, { recursive: true });
    } catch {
      /* ignore */
    }
    const downloadParams = {
      behavior: 'allow',
      downloadPath: this.config.outputDir,
      eventsEnabled: true,
    };
    if (this.browserContextId) downloadParams.browserContextId = this.browserContextId;
    await this.send('Browser.setDownloadBehavior', downloadParams).catch((error) =>
      this.log('setDownloadBehavior failed:', error.message)
    );

    // Permissions
    if (this.config.grantPermissions?.length) {
      const mapped = [...new Set(this.config.grantPermissions.map((p) => PERMISSION_MAP[p]).filter(Boolean))];
      if (mapped.length) {
        await this.send('Browser.grantPermissions', { permissions: mapped }).catch((error) =>
          this.log('grantPermissions failed:', error.message)
        );
      }
    }

    // Storage state (cookies + localStorage origins)
    await this._applyStorageState().catch((error) => this.log('storage state failed:', error.message));

    await this.send('Target.setDiscoverTargets', { discover: true });

    // Attach page targets that already exist (persistent profile / CDP attach).
    const existing = await this.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    for (const info of existing.targetInfos || []) {
      if (!this._shouldAttach(info)) continue;
      if (this._pagesByTarget.has(info.targetId)) continue;
      try {
        await this.attachPage(info.targetId);
      } catch (error) {
        this.log('attach existing page failed:', error.message);
      }
    }
    this.log('browser ready', {
      mode: this.mode,
      owned: this.owned,
      product: this.versionInfo?.product,
      pages: this._pages.length,
    });
  }

  async _applyStorageState() {
    if (!this.config.storageState) return;
    const raw = JSON.parse(fs.readFileSync(this.config.storageState, 'utf8'));
    this._rawStorageState = raw;
    if (Array.isArray(raw.cookies) && raw.cookies.length) {
      await this.setCookies(raw.cookies);
    }
    if (Array.isArray(raw.origins)) this.storageOrigins = raw.origins;
  }

  storageStateScript() {
    if (!this.storageOrigins?.length) return null;
    const data = JSON.stringify(this.storageOrigins);
    return `(() => { try { var data = ${data}; var origin = location.origin; var entry = data.find(function(o){ return o.origin === origin; }); if (entry && entry.localStorage) { for (var i = 0; i < entry.localStorage.length; i++) { localStorage.setItem(entry.localStorage[i].name, entry.localStorage[i].value); } } } catch (e) {} })();`;
  }

  /* ------------------------------------------------------------------ */
  /*                              sending                               */
  /* ------------------------------------------------------------------ */

  send(method, params = {}, options = {}) {
    return this.connection.send(method, params, undefined, options);
  }

  _shouldAttach(targetInfo) {
    if (!targetInfo || targetInfo.type !== 'page') return false;
    if (this.owned) return true;
    if (this.browserContextId) return targetInfo.browserContextId === this.browserContextId;
    return !targetInfo.browserContextId;
  }

  /* ------------------------------------------------------------------ */
  /*                           target events                            */
  /* ------------------------------------------------------------------ */

  _onBrowserEvent(message) {
    const { method, params, sessionId } = message;
    if (sessionId) {
      const page = this._pagesBySession.get(sessionId);
      if (page) page._onEvent(method, params);
      return;
    }
    switch (method) {
      case 'Target.targetCreated': {
        const info = params.targetInfo;
        if (!this._shouldAttach(info)) return;
        if (this._pagesByTarget.has(info.targetId) || this._attaching.has(info.targetId)) return;
        this.attachPage(info.targetId)
          .then((page) => {
            if (!page || page.closed) return;
            this.emit('page', page);
          })
          .catch((error) => this.log('attach new page failed:', error.message));
        return;
      }
      case 'Target.targetInfoChanged': {
        const info = params.targetInfo;
        if (!this._shouldAttach(info)) return;
        if (this._pagesByTarget.has(info.targetId) || this._attaching.has(info.targetId)) return;
        this.attachPage(info.targetId)
          .then((page) => {
            if (!page || page.closed) return;
            this.emit('page', page);
          })
          .catch(() => {});
        return;
      }
      case 'Target.targetDestroyed': {
        const page = this._pagesByTarget.get(params.targetId);
        if (page) this._cleanupPage(page);
        return;
      }
      case 'Target.detachedFromTarget': {
        const page = this._pagesBySession.get(params.sessionId);
        if (page) this._cleanupPage(page);
        return;
      }
      case 'Browser.downloadWillBegin': {
        const filename = params.suggestedFilename || `download-${Date.now()}`;
        const entry = {
          guid: params.guid,
          filename,
          url: params.url,
          outputFile: path.join(this.config.outputDir, filename),
          finished: false,
          state: 'inProgress',
          error: null,
          reported: false,
        };
        this.downloads.push(entry);
        if (this.downloads.length > 30) this.downloads.splice(0, this.downloads.length - 30);
        this.lastDownloadAt = Date.now();
        this.emit('downloadWillBegin', entry);
        return;
      }
      case 'Browser.downloadProgress': {
        const entry = this.downloads.find((d) => d.guid === params.guid);
        if (!entry) return;
        entry.state = params.state;
        if (params.state === 'completed') entry.finished = true;
        else if (params.state === 'canceled') {
          entry.finished = true;
          entry.error = 'canceled';
        }
        return;
      }
      case 'Tracing.dataCollected': {
        if (Array.isArray(params.value)) this._traceChunks.push(...params.value);
        return;
      }
      case 'Tracing.tracingComplete': {
        if (this._traceResolve) {
          const resolve = this._traceResolve;
          this._traceResolve = null;
          resolve();
        }
        return;
      }
      default:
        return;
    }
  }

  takeRecentDownloads() {
    const out = this.downloads.filter((entry) => !entry.reported);
    for (const entry of out) if (entry.finished) entry.reported = true;
    return out;
  }

  /* ------------------------------------------------------------------ */
  /*                              pages                                 */
  /* ------------------------------------------------------------------ */

  async attachPage(targetId) {
    if (this._pagesByTarget.has(targetId)) return this._pagesByTarget.get(targetId);
    if (this._attaching.has(targetId)) return await this._attaching.get(targetId);
    const promise = (async () => {
      const attached = await this.send('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = attached.sessionId;
      const page = new CdpPage(this, targetId, sessionId, this.config);
      this._pages.push(page);
      this._pagesByTarget.set(targetId, page);
      this._pagesBySession.set(sessionId, page);
      return page;
    })();
    this._attaching.set(targetId, promise);
    try {
      const page = await promise;
      return page;
    } catch (error) {
      this._pagesByTarget.delete(targetId);
      throw error;
    } finally {
      this._attaching.delete(targetId);
    }
  }

  _cleanupPage(page) {
    if (!page) return;
    this._pages = this._pages.filter((p) => p !== page);
    this._pagesByTarget.delete(page.targetId);
    this._pagesBySession.delete(page.sessionId);
    page._markClosed();
  }

  pages() {
    return [...this._pages];
  }

  async newPage({ url = 'about:blank' } = {}) {
    const params = { url };
    if (this.browserContextId) params.browserContextId = this.browserContextId;
    const created = await this.send('Target.createTarget', params);
    const targetId = created.targetId;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const page = this._pagesByTarget.get(targetId);
      if (page) {
        await page.initialized;
        return page;
      }
      await sleep(20);
    }
    const page = await this.attachPage(targetId);
    await page.initialized;
    return page;
  }

  async closePage(page) {
    if (!page) return;
    await this.send('Target.closeTarget', { targetId: page.targetId }).catch((error) => {
      this.log('closeTarget failed:', error.message);
    });
    this._cleanupPage(page);
  }

  async activateTarget(targetId) {
    await this.send('Target.activateTarget', { targetId });
  }

  async closeBrowserContext() {
    // Used by CDP-attach isolated mode cleanup: closes the temporary context.
    if (!this.browserContextId) return;
    const id = this.browserContextId;
    this.browserContextId = null;
    await this.send('Target.disposeBrowserContext', { browserContextId: id }).catch(() => {});
  }

  /* ------------------------------------------------------------------ */
  /*                              cookies                               */
  /* ------------------------------------------------------------------ */

  async getCookies(urls) {
    if (urls?.length) {
      const page = this._pages[0];
      if (page) {
        const result = await page
          .send('Network.getCookies', { urls }, { timeout: this.config.timeoutAction })
          .catch(() => null);
        if (result) return (result.cookies || []).map(normalizeCookie);
      }
    }
    const params = {};
    if (this.browserContextId) params.browserContextId = this.browserContextId;
    const result = await this.send('Storage.getCookies', params);
    return (result.cookies || []).map(normalizeCookie);
  }

  async setCookies(cookies) {
    const params = { cookies: (cookies || []).map(cookieParam) };
    if (this.browserContextId) params.browserContextId = this.browserContextId;
    await this.send('Storage.setCookies', params);
  }

  async clearCookies() {
    const params = {};
    if (this.browserContextId) params.browserContextId = this.browserContextId;
    await this.send('Storage.clearCookies', params);
  }

  /* ------------------------------------------------------------------ */
  /*                              tracing                               */
  /* ------------------------------------------------------------------ */

  async startTracing() {
    this._traceChunks = [];
    this._traceDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Tracing did not complete in time')), 20000);
      timer.unref?.();
      this._traceResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    // Errors from _traceDone are reported by stopTracing(); avoid unhandled rejections.
    this._traceDone.catch(() => {});
    await this.send('Tracing.start', {
      categories:
        '-*,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-devtools.screenshot,blink.user_timing,v8.execute',
      transferMode: 'ReportEvents',
    });
  }

  async stopTracing(filePath) {
    if (!this._traceDone) throw new Error('Tracing is not running. Use browser_start_tracing first.');
    const done = this._traceDone;
    await this.send('Tracing.end');
    await done;
    this._traceDone = null;
    const payload = JSON.stringify({ traceEvents: this._traceChunks });
    this._traceChunks = [];
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, payload);
    return payload.length;
  }

  get tracingActive() {
    return Boolean(this._traceDone);
  }

  /* ------------------------------------------------------------------ */
  /*                         lifecycle / shutdown                       */
  /* ------------------------------------------------------------------ */

  _handleDisconnected() {
    if (this._closed) return;
    this._closed = true;
    for (const page of [...this._pages]) page._markClosed();
    this._pages = [];
    this._pagesByTarget.clear();
    this._pagesBySession.clear();
    this.emit('disconnected');
  }

  isConnected() {
    return !this._closed && !this.connection.closed;
  }

  async waitForChildExit(timeout) {
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) return true;
    if (!this._childExitPromise) return true;
    return await Promise.race([this._childExitPromise, sleep(timeout).then(() => false)]);
  }

  async close() {
    if (this._closing || this._closed) return;
    this._closing = true;
    if (this._exitHook) {
      process.removeListener('exit', this._exitHook);
      this._exitHook = undefined;
    }
    try {
      if (!this.owned) {
        // CDP attach: disconnect only; never touch the external browser.
        if (this.browserContextId) {
          await this.send('Target.disposeBrowserContext', { browserContextId: this.browserContextId }).catch(() => {});
          this.browserContextId = null;
        }
        await this.connection.close();
        this._handleDisconnected();
        return;
      }

      const closeTimeout = this.config.closeTimeoutMs ?? 2000;
      const deadline = Date.now() + closeTimeout;
      // Politely ask the browser to exit; the command may not reply when the
      // browser closes immediately, so never wait longer than the budget.
      const closeCommand = this.send('Browser.close', {}, { timeout: closeTimeout }).catch(() => {});
      let exited = false;
      while (Date.now() < deadline) {
        exited = await this.waitForChildExit(Math.min(150, Math.max(10, deadline - Date.now())));
        if (exited) break;
      }
      if (!exited) {
        this.log('graceful close timed out; sending SIGTERM');
        try {
          this.child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        exited = await this.waitForChildExit(500);
      }
      if (!exited) {
        this.log('process still alive; sending SIGKILL');
        try {
          this.child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        await this.waitForChildExit(1200);
      }
      if (!exited) {
        // The child ignored SIGTERM and SIGKILL (should not happen). Last
        // resort: SIGKILL the whole process group, then continue.
        this.log('child survived SIGKILL; killing process group');
        try {
          if (process.platform !== 'win32' && this.child.pid) {
            process.kill(-this.child.pid, 'SIGKILL');
          }
        } catch {
          /* ignore */
        }
        await this.waitForChildExit(800);
      }
      void closeCommand;
      await this.connection.close();
      this._handleDisconnected();
    } catch (error) {
      this.log('close error:', error?.message || error);
      if (this.owned && this.child) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      this._handleDisconnected();
    } finally {
      this._closing = false;
      if (this.tempProfile && this.userDataDir) {
        try {
          fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          /* ignore */
        }
      }
    }
  }
}
