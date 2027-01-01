import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { buildSnapshot } from './snapshot.js';
import {
  PAGE_HELPERS,
  queryElementExpression,
  queryCountExpression,
  textVisibleExpression,
} from './query.js';
import { describeKey, modifierMask, modifierFlagFor } from './keys.js';
import { sleep } from '../utils.js';

const GOOD_ROLES = new Set([
  'button',
  'link',
  'heading',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'tab',
  'switch',
  'slider',
  'spinbutton',
  'img',
  'list',
  'listitem',
  'dialog',
  'alert',
  'paragraph',
  'table',
  'row',
  'cell',
  'columnheader',
]);

function escapeSingle(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function exceptionMessage(details) {
  if (!details) return 'Unknown page error';
  const exception = details.exception || {};
  const text = exception.description || exception.value || details.text || 'Page error';
  const line = details.lineNumber !== undefined ? ` (line ${details.lineNumber + 1})` : '';
  return `${text}${line}`;
}

function previewArg(arg) {
  if (!arg) return '';
  if (arg.type === 'string') return arg.value;
  if (arg.type === 'undefined') return 'undefined';
  if (arg.value !== undefined) {
    if (arg.type === 'object' && arg.subtype === 'null') return 'null';
    return String(arg.value);
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.type === 'object' && arg.preview) {
    const { preview } = arg;
    if (preview.subtype === 'array' && preview.properties) {
      return `[${preview.properties.map((p) => p.value || p.description || '').join(', ')}${preview.overflow ? ', …' : ''}]`;
    }
    if (preview.properties) {
      const body = preview.properties.map((p) => `${p.name}: ${p.value || p.description || ''}`).join(', ');
      return `${preview.description || 'Object'} { ${body}${preview.overflow ? ', …' : ''} }`;
    }
  }
  return arg.description !== undefined ? arg.description : arg.type || '';
}

function mapConsoleType(type) {
  switch (type) {
    case 'warning':
      return 'warning';
    case 'error':
      return 'error';
    case 'assert':
      return 'error';
    case 'debug':
      return 'debug';
    case 'info':
      return 'info';
    default:
      return type || 'log';
  }
}

function mapLogLevel(level) {
  if (level === 'error') return 'error';
  if (level === 'warning') return 'warning';
  if (level === 'verbose') return 'debug';
  return 'info';
}

function buttonMask(button) {
  if (button === 'left') return 1;
  if (button === 'right') return 2;
  if (button === 'middle') return 4;
  return 1;
}

/**
 * One attached page target. Emits high-level events consumed by Tab:
 * console, pageerror, request, response, requestfailed, dialog, filechooser,
 * framenavigated, close.
 */
export class CdpPage extends EventEmitter {
  constructor(browser, targetId, sessionId, config) {
    super();
    this.browser = browser;
    this.connection = browser.connection;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.config = config;

    this.mainFrameId = '';
    this.url = 'about:blank';
    this.titleCache = '';
    this.closed = false;
    this.initError = undefined;

    this._requests = new Map();
    this._refs = new Map();
    this._lastSnapshotFull = undefined;

    this._lifecycleByLoader = new Map();
    this._lifecycleWaiters = new Set();
    this._dialogDepth = 0;

    this.initialized = this._init().catch((error) => {
      this.initError = error;
      this.browser.log('page init failed:', error?.message || error);
    });
  }

  log(...args) {
    this.browser.log(`[page ${this.targetId.slice(0, 8)}]`, ...args);
  }

  send(method, params = {}, options = {}) {
    return this.connection.send(method, params, this.sessionId, options);
  }

  /* ------------------------------------------------------------------ */
  /*                              init                                  */
  /* ------------------------------------------------------------------ */

  async _init() {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('DOM.enable');
    await this.send('Network.enable');
    await this.send('Log.enable');
    await this.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});

    try {
      const ft = await this.send('Page.getFrameTree');
      const frame = ft.frameTree?.frame;
      if (frame) {
        this.mainFrameId = frame.id;
        this.url = frame.url || 'about:blank';
      }
    } catch (error) {
      this.log('getFrameTree failed:', error.message);
    }

    if (this.browser.applyViewport) {
      const viewport = this.config.viewport || { width: 1280, height: 720 };
      await this.setViewportSize(viewport).catch((error) => this.log('viewport emulation failed:', error.message));
    }
    if (this.config.userAgent) {
      await this.send('Emulation.setUserAgentOverride', { userAgent: this.config.userAgent }).catch((error) =>
        this.log('UA override failed:', error.message)
      );
    }
    if (this.config.ignoreHTTPSErrors) {
      await this.send('Security.setIgnoreCertificateErrors', { ignore: true }).catch((error) =>
        this.log('ignore-certificate failed:', error.message)
      );
    }
    if (this.config.blockServiceWorkers) {
      await this.send('Network.setBypassServiceWorker', { bypass: true }).catch((error) =>
        this.log('bypass service worker failed:', error.message)
      );
    }
    for (const source of this.browser.initScripts) {
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source }).catch((error) =>
        this.log('init script failed:', error.message)
      );
    }
    const storageScript = this.browser.storageStateScript();
    if (storageScript) {
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source: storageScript }).catch(() => {});
    }
  }

  /* ------------------------------------------------------------------ */
  /*                            CDP events                              */
  /* ------------------------------------------------------------------ */

  _onEvent(method, params) {
    switch (method) {
      case 'Page.frameNavigated': {
        const frame = params.frame;
        if (!frame) return;
        if (!frame.parentId) {
          this.mainFrameId = frame.id;
          this.url = frame.url || this.url;
          this._refs.clear();
          this._lastSnapshotFull = undefined;
          this.emit('framenavigated', { frameId: frame.id, url: this.url, parentId: undefined });
        }
        return;
      }
      case 'Page.lifecycleEvent': {
        if (params.frameId && this.mainFrameId && params.frameId !== this.mainFrameId) return;
        const loaderId = params.loaderId || '';
        if (loaderId && params.name) {
          if (!this._lifecycleByLoader.has(loaderId)) this._lifecycleByLoader.set(loaderId, new Set());
          this._lifecycleByLoader.get(loaderId).add(params.name);
          if (this._lifecycleByLoader.size > 20) {
            const first = this._lifecycleByLoader.keys().next().value;
            this._lifecycleByLoader.delete(first);
          }
        }
        for (const waiter of [...this._lifecycleWaiters]) {
          if (waiter.name !== params.name) continue;
          if (waiter.loaderId && waiter.loaderId !== loaderId) continue;
          waiter.resolve(params);
        }
        return;
      }
      case 'Page.javascriptDialogOpening': {
        this._dialogDepth++;
        this.emit('dialog', {
          type: params.type,
          message: params.message,
          defaultPrompt: params.defaultPrompt,
          url: params.url,
        });
        return;
      }
      case 'Page.javascriptDialogClosed': {
        this._dialogDepth = Math.max(0, this._dialogDepth - 1);
        return;
      }
      case 'Page.fileChooserOpened': {
        this.emit('filechooser', { backendNodeId: params.backendNodeId, mode: params.mode });
        return;
      }
      case 'Runtime.consoleAPICalled': {
        const text = (params.args || []).map(previewArg).join(' ');
        const frame = params.stackTrace?.callFrames?.[0];
        this.emit('console', {
          type: mapConsoleType(params.type),
          text,
          url: frame?.url || this.url,
          lineNumber: frame?.lineNumber ?? 0,
        });
        return;
      }
      case 'Runtime.exceptionThrown': {
        const details = params.exceptionDetails || {};
        const exception = details.exception || {};
        const text = exception.description || exception.value || details.text || 'Uncaught exception';
        this.emit('pageerror', {
          type: 'error',
          text: String(text),
          url: details.url || this.url,
          lineNumber: details.lineNumber ?? 0,
        });
        return;
      }
      case 'Log.entryAdded': {
        const entry = params.entry || {};
        this.emit('console', {
          type: mapLogLevel(entry.level),
          text: entry.text || '',
          url: entry.url || '',
          lineNumber: entry.lineNumber ?? 0,
        });
        return;
      }
      case 'Network.requestWillBeSent': {
        const request = params.request || {};
        const info = {
          requestId: params.requestId,
          method: request.method || 'GET',
          url: request.url || '',
          resourceType: params.type || 'Other',
          status: undefined,
          statusText: undefined,
          failed: undefined,
        };
        this._requests.set(params.requestId, info);
        this.emit('request', info);
        return;
      }
      case 'Network.responseReceived': {
        const response = params.response || {};
        const info = this._requests.get(params.requestId);
        if (info) {
          info.status = response.status;
          info.statusText = response.statusText;
        }
        this.emit('response', {
          requestId: params.requestId,
          status: response.status,
          statusText: response.statusText,
        });
        return;
      }
      case 'Network.loadingFailed': {
        const info = this._requests.get(params.requestId);
        if (info) info.failed = params.errorText || 'failed';
        this.emit('requestfailed', { requestId: params.requestId, errorText: params.errorText || 'failed' });
        return;
      }
      default:
        return;
    }
  }

  _markClosed() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  /* ------------------------------------------------------------------ */
  /*                          evaluate / runtime                        */
  /* ------------------------------------------------------------------ */

  async evaluate(expression, { timeout } = {}) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      { timeout: timeout ?? this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return result.result?.value;
  }

  async evaluateFunction(fnDeclaration, ...args) {
    const expression = args.length
      ? `(${fnDeclaration})(${args.map((a) => JSON.stringify(a)).join(', ')})`
      : `(${fnDeclaration})()`;
    return this.evaluate(expression);
  }

  async callOn(objectId, fnDeclaration, args = [], { timeout, returnByValue = true } = {}) {
    const callArgs = args.map((value) => ({ value }));
    const result = await this.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: fnDeclaration,
        arguments: callArgs,
        returnByValue,
        awaitPromise: true,
        userGesture: true,
      },
      { timeout: timeout ?? this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return returnByValue ? result.result?.value : result.result;
  }

  async evaluateOnBackendNode(backendNodeId, fnDeclaration, ...args) {
    const objectId = await this.objectIdForBackend(backendNodeId);
    const result = await this.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: fnDeclaration,
        arguments: [{ objectId }, ...args.map((value) => ({ value }))],
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      { timeout: this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return result.result?.value;
  }

  async objectIdForBackend(backendNodeId) {
    try {
      const resolved = await this.send('DOM.resolveNode', { backendNodeId });
      if (!resolved.object?.objectId) throw new Error('node has no objectId');
      return resolved.object.objectId;
    } catch (error) {
      throw new Error(
        `Element is no longer available (detached or page changed). Take a new snapshot with browser_snapshot and retry. (${error.message})`
      );
    }
  }

  /* ------------------------------------------------------------------ */
  /*                           navigation                               */
  /* ------------------------------------------------------------------ */

  async navigate(url) {
    let sawDownload = false;
    const onDownload = () => {
      sawDownload = true;
    };
    const beforeDownloadAt = this.browser.lastDownloadAt;
    this.browser.on('downloadWillBegin', onDownload);
    try {
      const result = await this.send('Page.navigate', { url }, { timeout: this.config.timeoutNavigation });
      if (result.errorText) {
        const recentDownload =
          sawDownload ||
          (this.browser.lastDownloadAt &&
            this.browser.lastDownloadAt !== beforeDownloadAt &&
            Date.now() - this.browser.lastDownloadAt < 2000);
        if (result.errorText === 'net::ERR_ABORTED' && recentDownload) {
          await sleep(300);
          return;
        }
        throw new Error(`page.goto: ${result.errorText} at ${url}`);
      }
      if (result.loaderId && result.frameId) {
        await this._waitForLifecycle(result.loaderId, 'DOMContentLoaded', this.config.timeoutNavigation).catch((error) => {
          this.log('DOMContentLoaded wait:', error.message);
        });
      }
      await this.waitForLoadState('load', { timeout: this.config.navLoadWaitMs });
    } finally {
      this.browser.off('downloadWillBegin', onDownload);
    }
  }

  _waitForLifecycle(loaderId, name, timeout) {
    if (loaderId && this._lifecycleByLoader.get(loaderId)?.has(name)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { loaderId, name, resolve: (params) => finish(params), reject };
      const timer = setTimeout(() => {
        this._lifecycleWaiters.delete(waiter);
        reject(new Error(`Timed out after ${timeout}ms waiting for ${name}`));
      }, timeout);
      timer.unref?.();
      const finish = (value) => {
        clearTimeout(timer);
        this._lifecycleWaiters.delete(waiter);
        resolve(value);
      };
      this._lifecycleWaiters.add(waiter);
    });
  }

  async waitForLoadState(state = 'load', { timeout = this.config.navLoadWaitMs } = {}) {
    const targetName = state === 'domcontentloaded' ? 'DOMContentLoaded' : 'load';
    // Fast path: readyState already satisfies the request.
    try {
      const ready = await this.evaluate('document.readyState', { timeout: Math.min(timeout, 500) });
      if (targetName === 'load' && ready === 'complete') return;
      if (targetName === 'DOMContentLoaded' && ready && ready !== 'loading') return;
    } catch {
      /* JS blocked or context busy; fall through to waiting on events */
    }
    try {
      await this._waitForLifecycle(undefined, targetName, Math.max(0, timeout));
    } catch {
      /* bounded wait, like Playwright MCP's waitForLoadState().catch() */
    }
  }

  async waitForReady({ timeout = this.config.navLoadWaitMs } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate('document.readyState', { timeout: 1000 });
        if (state === 'complete') return true;
      } catch {
        /* navigation in progress */
      }
      await sleep(50);
    }
    return false;
  }

  async _goHistory(delta) {
    const history = await this.send('Page.getNavigationHistory');
    const entry = history.entries[history.currentIndex + delta];
    if (!entry) return null;
    await this.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    const deadline = Date.now() + Math.min(this.config.timeoutNavigation || 60000, 15000);
    while (Date.now() < deadline) {
      try {
        const href = await this.evaluate('location.href', { timeout: 1000 });
        if (href === entry.url) break;
      } catch {
        /* navigation in progress */
      }
      await sleep(50);
    }
    await this.waitForReady({ timeout: this.config.navLoadWaitMs });
    return entry.url;
  }

  async goBack() {
    return await this._goHistory(-1);
  }

  async goForward() {
    return await this._goHistory(1);
  }

  async reload() {
    await this.send('Page.reload', {});
    await sleep(50);
    await this.waitForReady({ timeout: this.config.navLoadWaitMs });
  }

  async title() {
    const title = await this.evaluate('document.title', { timeout: this.config.timeoutAction });
    this.titleCache = String(title ?? '');
    return this.titleCache;
  }

  currentUrl() {
    return this.url;
  }

  /* ------------------------------------------------------------------ */
  /*                        snapshot / references                       */
  /* ------------------------------------------------------------------ */

  async snapshot() {
    const ax = await this.send('Accessibility.getFullAXTree', { depth: -1 }, { timeout: this.config.timeoutAction });
    const axNodes = ax.nodes || [];

    // Focused element (for [active] markers)
    let activeBackendNodeId;
    try {
      const active = await this.send(
        'Runtime.evaluate',
        { expression: 'document.activeElement', returnByValue: false },
        { timeout: 1000 }
      );
      if (active.result?.objectId) {
        const described = await this.send('DOM.describeNode', { objectId: active.result.objectId }, { timeout: 1000 });
        const name = described.node?.nodeName;
        if (name && name !== 'BODY' && name !== 'HTML') activeBackendNodeId = described.node.backendNodeId;
      }
    } catch {
      /* optional decoration */
    }

    // Link targets (for - /url: lines)
    const hrefs = new Map();
    const linkNodes = axNodes.filter((node) => node.role?.value === 'link' && node.backendDOMNodeId).slice(0, 60);
    if (linkNodes.length) {
      await Promise.all(
        linkNodes.map(async (node) => {
          try {
            const described = await this.send(
              'DOM.describeNode',
              { backendNodeId: node.backendDOMNodeId },
              { timeout: 1000 }
            );
            const attributes = described.node?.attributes || [];
            for (let i = 0; i < attributes.length; i += 2) {
              if (attributes[i] === 'href') {
                hrefs.set(node.backendDOMNodeId, attributes[i + 1]);
                break;
              }
            }
          } catch {
            /* ignore */
          }
        })
      );
    }

    const built = buildSnapshot(axNodes, { activeBackendNodeId, hrefs });
    this._refs = built.refs;
    const full = built.text;
    const incremental = this._lastSnapshotFull === full ? '' : full;
    this._lastSnapshotFull = full;
    return { full, incremental };
  }

  resolveRef(ref) {
    const info = this._refs.get(String(ref));
    if (!info) {
      throw new Error(
        `Ref ${ref} not found in the current page snapshot. Try capturing a new snapshot with browser_snapshot.`
      );
    }
    return info;
  }

  async resolvedLocatorCode(info) {
    if (info.role && GOOD_ROLES.has(info.role) && info.name) {
      return `getByRole('${escapeSingle(info.role)}', { name: '${escapeSingle(info.name)}' })`;
    }
    if (info.role && GOOD_ROLES.has(info.role)) {
      const css = await this.selectorForBackendNode(info.backendNodeId).catch(() => '');
      if (!css) return `getByRole('${escapeSingle(info.role)}')`;
    }
    const css = await this.selectorForBackendNode(info.backendNodeId).catch(() => '');
    return `locator('${escapeSingle(css || `[ref=${info.ref || ''}]`)}')`;
  }

  async createRefLocator(ref, description) {
    const info = this.resolveRef(ref);
    const locator = new RefLocator(this, info, description);
    const resolved = await this.resolvedLocatorCode(info);
    return { locator, resolved };
  }

  async selectorForBackendNode(backendNodeId) {
    const objectId = await this.objectIdForBackend(backendNodeId);
    return await this.callOn(objectId, `function(){ ${PAGE_HELPERS}\n return __ymcpCssSelector(this); }`, []);
  }

  /* ------------------------------------------------------------------ */
  /*                             queries                                */
  /* ------------------------------------------------------------------ */

  async queryObject(query, index = 0) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression: queryElementExpression(query, index), returnByValue: false, awaitPromise: false },
      { timeout: this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    const res = result.result;
    if (!res || res.subtype === 'null' || !res.objectId) return null;
    return res.objectId;
  }

  async countQuery(query) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression: queryCountExpression(query), returnByValue: true, awaitPromise: false },
      { timeout: this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return Number(result.result?.value ?? 0);
  }

  async countByRole(role, accessibleName) {
    return await this.countQuery({ role, name: accessibleName, exact: false });
  }

  async hasVisibleText(text) {
    const result = await this.send(
      'Runtime.evaluate',
      { expression: textVisibleExpression(text, false), returnByValue: true, awaitPromise: false },
      { timeout: this.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return Boolean(result.result?.value);
  }

  async waitForText(text, { state = 'visible', timeout = this.config.timeoutAction } = {}) {
    const deadline = Date.now() + timeout;
    const expression = textVisibleExpression(text, false);
    while (Date.now() < deadline) {
      try {
        const result = await this.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: false },
          { timeout: Math.min(1000, Math.max(100, timeout)) }
        );
        if (!result.exceptionDetails) {
          const visible = Boolean(result.result?.value);
          if (state === 'visible' && visible) return true;
          if (state === 'hidden' && !visible) return true;
        }
      } catch {
        /* keep polling */
      }
      await sleep(100);
    }
    throw new Error(`Timeout ${timeout}ms exceeded waiting for text "${text}" to be ${state}`);
  }

  /* ------------------------------------------------------------------ */
  /*                        element action helpers                      */
  /* ------------------------------------------------------------------ */

  _isBackendTarget(target) {
    return target && target.backendNodeId !== undefined;
  }

  async _resolveObjectId(target) {
    if (target.objectId) return target.objectId;
    return await this.objectIdForBackend(target.backendNodeId);
  }

  async _prepareTarget(target, timeout = this.config.timeoutAction) {
    const deadline = Date.now() + timeout;
    let objectId = await this._resolveObjectId(target);
    let lastReason = 'element is not actionable';
    while (Date.now() < deadline) {
      try {
        const state = await this.callOn(
          objectId,
          `function(){
            if (!this || !this.isConnected) return { ok: false, reason: 'element is detached' };
            try { this.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
            var st = getComputedStyle(this);
            var r = this.getBoundingClientRect();
            var visible = st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) !== 0 && r.width > 0 && r.height > 0;
            var enabled = !this.disabled && this.getAttribute('aria-disabled') !== 'true';
            var x = r.left + r.width / 2;
            var y = r.top + r.height / 2;
            var inView = x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight;
            return {
              ok: visible && enabled && inView,
              visible: visible,
              enabled: enabled,
              inView: inView,
              x: x,
              y: y,
              reason: !visible ? 'element is not visible' : (!enabled ? 'element is disabled' : (!inView ? 'element is outside viewport' : ''))
            };
          }`,
          []
        );
        if (state && state.ok) {
          return { objectId, x: state.x, y: state.y };
        }
        lastReason = state?.reason || lastReason;
      } catch (error) {
        lastReason = error.message;
      }
      await sleep(50);
    }
    throw new Error(`Timeout ${timeout}ms exceeded: ${lastReason}`);
  }

  async _getBox(target) {
    const params = target.objectId ? { objectId: target.objectId } : { backendNodeId: target.backendNodeId };
    const box = await this.send('DOM.getBoxModel', params);
    const quad = box.model.border || box.model.content;
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const width = Math.max(...xs) - x;
    const height = Math.max(...ys) - y;
    return { x, y, width, height };
  }

  async _scrollIntoViewTarget(target) {
    const objectId = await this._resolveObjectId(target);
    await this.callOn(objectId, `function(){ try { this.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {} }`, []);
    return objectId;
  }

  async _mouse(type, params, { timeout = 0 } = {}) {
    return await this.send('Input.dispatchMouseEvent', { type, ...params }, { timeout });
  }

  async clickTarget(target, { button = 'left', clickCount = 1, modifiers = [], timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    const mask = modifierMask(modifiers);
    await this._mouse('mouseMoved', { x: prepared.x, y: prepared.y, modifiers: mask, buttons: 0 });
    for (let i = 1; i <= clickCount; i++) {
      await this._mouse('mousePressed', {
        x: prepared.x,
        y: prepared.y,
        button,
        clickCount: i,
        modifiers: mask,
        buttons: buttonMask(button),
      });
      await this._mouse('mouseReleased', {
        x: prepared.x,
        y: prepared.y,
        button,
        clickCount: i,
        modifiers: mask,
        buttons: 0,
      });
    }
    return prepared;
  }

  async hoverTarget(target, { timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    await this._mouse('mouseMoved', { x: prepared.x, y: prepared.y, buttons: 0 }, { timeout: 10000 });
    return prepared;
  }

  async focusTarget(target) {
    const objectId = await this._resolveObjectId(target);
    await this.callOn(objectId, `function(){ try { this.focus(); } catch (e) {} }`, []);
    return objectId;
  }

  async pressKey(key) {
    const def = describeKey(key);
    if (def.unicodeOnly) {
      await this.send('Input.insertText', { text: def.text }, { timeout: 0 });
      return;
    }
    const flags = modifierFlagFor(def.modifiers);
    const base = {
      modifiers: def.modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      ...flags,
    };
    const down = { type: 'keyDown', ...base };
    if (def.text !== undefined && def.text !== null) {
      down.text = def.text;
      down.unmodifiedText = def.text;
    }
    await this.send('Input.dispatchKeyEvent', down, { timeout: 0 });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, { timeout: 0 });
  }

  async fillTarget(target, text, { timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    return await this.callOn(
      prepared.objectId,
      `function(text){
        this.focus();
        if (this.isContentEditable) {
          this.textContent = text;
          this.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
          return this.textContent;
        }
        var proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(this, text); else this.value = text;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return this.value;
      }`,
      [String(text)]
    );
  }

  async typeTarget(target, text, { timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    await this.callOn(
      prepared.objectId,
      `function(){
        this.focus();
        try {
          if (this.isContentEditable) {
            var range = document.createRange();
            range.selectNodeContents(this);
            range.collapse(false);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } else if (this.value !== undefined && this.setSelectionRange) {
            var len = String(this.value).length;
            this.setSelectionRange(len, len);
          }
        } catch (e) {}
      }`,
      []
    );
    for (const ch of String(text)) {
      if (ch === '\n' || ch === '\r') await this.pressKey('Enter');
      else await this.pressKey(ch);
    }
    return prepared;
  }

  async pressTarget(target, key, { timeout } = {}) {
    const objectId = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    await this.callOn(objectId.objectId, `function(){ try { this.focus(); } catch (e) {} }`, []);
    await this.pressKey(key);
  }

  async selectOptionTarget(target, selection, { timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    let values = [];
    let labels = [];
    if (Array.isArray(selection)) values = selection.map(String);
    else if (selection && typeof selection === 'object') {
      if (selection.label !== undefined) labels = [String(selection.label)];
      if (selection.value !== undefined) values = Array.isArray(selection.value) ? selection.value.map(String) : [String(selection.value)];
      if (selection.label === undefined && selection.value === undefined) labels = Object.values(selection).flat().map(String);
    } else if (selection !== undefined) {
      values = [String(selection)];
    }
    return await this.callOn(
      prepared.objectId,
      `function(values, labels){
        var opts = Array.prototype.slice.call(this.options || []);
        function matches(o){
          if (labels && labels.length) return labels.indexOf(o.label) !== -1 || labels.indexOf((o.textContent || '').trim()) !== -1;
          return values.indexOf(o.value) !== -1 || values.indexOf(o.label) !== -1 || values.indexOf((o.textContent || '').trim()) !== -1;
        }
        opts.forEach(function(o){ o.selected = matches(o); });
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return Array.prototype.map.call(this.selectedOptions || [], function(o){ return o.value; });
      }`,
      [values, labels]
    );
  }

  async setCheckedTarget(target, checked, { timeout } = {}) {
    const prepared = await this._prepareTarget(target, timeout ?? this.config.timeoutAction);
    return await this.callOn(
      prepared.objectId,
      `function(want){
        var hasRadio = !!(this.form && this.querySelectorAll);
        if (!!this.checked !== want) {
          if (this.tagName === 'INPUT' && this.type === 'radio' && want) this.click();
          else if (!this.disabled) this.click();
        }
        return !!this.checked;
      }`,
      [Boolean(checked)]
    );
  }

  async inputValueTarget(target, { timeout } = {}) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(
      objectId,
      `function(){ return this.value !== undefined ? String(this.value) : (this.isContentEditable ? this.textContent : ''); }`,
      [],
      { timeout: timeout ?? this.config.timeoutAction }
    );
  }

  async isCheckedTarget(target, { timeout } = {}) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(objectId, `function(){ return !!this.checked; }`, [], {
      timeout: timeout ?? this.config.timeoutAction,
    });
  }

  async textContentTarget(target, { timeout } = {}) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(objectId, `function(){ return this.textContent; }`, [], {
      timeout: timeout ?? this.config.timeoutAction,
    });
  }

  async isVisibleTarget(target, { timeout } = {}) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(
      objectId,
      `function(){
        if (!this || !this.isConnected) return false;
        var st = getComputedStyle(this);
        var r = this.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }`,
      [],
      { timeout: timeout ?? this.config.timeoutAction }
    );
  }

  async dragTargets(startTarget, endTarget, { timeout } = {}) {
    const t = timeout ?? this.config.timeoutAction;
    await this._prepareTarget(startTarget, t);
    await this._prepareTarget(endTarget, t);
    const startId = await this._resolveObjectId(startTarget);
    const endId = await this._resolveObjectId(endTarget);
    const start = await this.callOn(
      startId,
      `function(){ var r = this.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }`,
      []
    );
    const end = await this.callOn(
      endId,
      `function(){ var r = this.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }`,
      []
    );
    await this._mouse('mouseMoved', { x: start.x, y: start.y, buttons: 0 });
    await this._mouse('mousePressed', { x: start.x, y: start.y, button: 'left', clickCount: 1, buttons: 1 });
    const steps = 5;
    for (let i = 1; i <= steps; i++) {
      const x = start.x + ((end.x - start.x) * i) / steps;
      const y = start.y + ((end.y - start.y) * i) / steps;
      await this._mouse('mouseMoved', { x, y, buttons: 1 });
      await sleep(10);
    }
    await this._mouse('mouseReleased', { x: end.x, y: end.y, button: 'left', clickCount: 1, buttons: 0 });
  }

  /* ---------------------------------------------------------------- */
  /*          text helpers used by verify_list_visible               */
  /* ---------------------------------------------------------------- */

  async countTextIn(target, text) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(
      objectId,
      `function(text){
        var want = String(text).replace(/\\s+/g, ' ').trim().toLowerCase();
        var nodes = Array.prototype.slice.call(this.querySelectorAll('*'));
        var hits = nodes.filter(function(el){
          var t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          return t.indexOf(want) !== -1;
        });
        return hits.filter(function(el){ return !hits.some(function(o){ return o !== el && el.contains(o); }); }).length;
      }`,
      [String(text)]
    );
  }

  async textIn(target, text) {
    const objectId = await this._resolveObjectId(target);
    return await this.callOn(
      objectId,
      `function(text){
        var want = String(text).replace(/\\s+/g, ' ').trim().toLowerCase();
        var nodes = Array.prototype.slice.call(this.querySelectorAll('*'));
        var hits = nodes.filter(function(el){
          var t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          return t.indexOf(want) !== -1;
        });
        var minimal = hits.filter(function(el){ return !hits.some(function(o){ return o !== el && el.contains(o); }); });
        if (!minimal.length) return null;
        return minimal[0].textContent;
      }`,
      [String(text)]
    );
  }

  /* ------------------------------------------------------------------ */
  /*                           media / files                            */
  /* ------------------------------------------------------------------ */

  async _captureScreenshot({ type = 'png', quality, fullPage = false, clip } = {}) {
    const params = { format: type === 'jpeg' ? 'jpeg' : 'png', fromSurface: true };
    if (type === 'jpeg') params.quality = quality || 90;
    if (clip) {
      params.captureBeyondViewport = true;
      params.clip = { ...clip, scale: 1 };
    } else if (fullPage) {
      const metrics = await this.send('Page.getLayoutMetrics', {}, { timeout: this.config.timeoutAction });
      const size = metrics.cssContentSize || metrics.contentSize;
      params.captureBeyondViewport = true;
      params.clip = {
        x: size?.x || 0,
        y: size?.y || 0,
        width: Math.max(1, Math.ceil(size?.width || 0)),
        height: Math.max(1, Math.ceil(size?.height || 0)),
        scale: 1,
      };
    }
    const result = await this.send('Page.captureScreenshot', params, { timeout: 30000 });
    return Buffer.from(result.data, 'base64');
  }

  async screenshot({ type = 'png', quality, fullPage = false } = {}) {
    return await this._captureScreenshot({ type, quality, fullPage });
  }

  async elementScreenshot(target, { type = 'png', quality } = {}) {
    const t = typeof target === 'number' ? { backendNodeId: target } : target;
    await this._scrollIntoViewTarget(t);
    const box = await this._getBox(t);
    const scroll = await this.evaluate('({ x: window.scrollX, y: window.scrollY })');
    return await this._captureScreenshot({
      type,
      quality,
      clip: {
        x: Math.max(0, box.x + (scroll?.x || 0)),
        y: Math.max(0, box.y + (scroll?.y || 0)),
        width: Math.max(1, box.width),
        height: Math.max(1, box.height),
      },
    });
  }

  async pdf({ path: filePath } = {}) {
    const result = await this.send('Page.printToPDF', { printBackground: true }, { timeout: 60000 });
    const buffer = Buffer.from(result.data, 'base64');
    if (filePath) await fs.promises.writeFile(filePath, buffer);
    return buffer;
  }

  async handleDialog(accept, promptText) {
    const params = { accept: Boolean(accept) };
    if (promptText !== undefined) params.promptText = String(promptText);
    await this.send('Page.handleJavaScriptDialog', params);
  }

  async setFiles(backendNodeId, paths) {
    if (Array.isArray(paths) && paths.length === 0) {
      // Cancelling the chooser: an empty file list clears the selection.
      await this.send('DOM.setFileInputFiles', { files: [], backendNodeId }).catch(() => {});
      return;
    }
    await this.send('DOM.setFileInputFiles', { files: paths, backendNodeId });
  }

  /* ------------------------------------------------------------------ */
  /*                              viewport                              */
  /* ------------------------------------------------------------------ */

  async setViewportSize(sizeOrWidth, heightArg) {
    const rawWidth = typeof sizeOrWidth === 'object' ? sizeOrWidth.width : sizeOrWidth;
    const rawHeight = typeof sizeOrWidth === 'object' ? sizeOrWidth.height : heightArg;
    const width = Math.max(1, Math.round(rawWidth));
    const height = Math.max(1, Math.round(rawHeight));
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    this._viewport = { width, height };
  }

  /* ------------------------------------------------------------------ */
  /*                        mouse / coordinate helpers                  */
  /* ------------------------------------------------------------------ */

  async mouseMove(x, y) {
    this._lastMousePos = { x, y };
    await this._mouse('mouseMoved', { x, y, buttons: 0 }, { timeout: 10000 });
  }

  async mouseClick(x, y, { button = 'left', clickCount = 1 } = {}) {
    this._lastMousePos = { x, y };
    await this._mouse('mouseMoved', { x, y, buttons: 0 }, { timeout: 10000 });
    for (let i = 1; i <= clickCount; i++) {
      await this._mouse('mousePressed', { x, y, button, clickCount: i, buttons: buttonMask(button) });
      await this._mouse('mouseReleased', { x, y, button, clickCount: i, buttons: 0 });
    }
  }

  async mouseDrag(startX, startY, endX, endY) {
    await this._mouse('mouseMoved', { x: startX, y: startY, buttons: 0 }, { timeout: 10000 });
    await this._mouse('mousePressed', { x: startX, y: startY, button: 'left', clickCount: 1, buttons: 1 });
    for (let i = 1; i <= 5; i++) {
      await this._mouse('mouseMoved', {
        x: startX + ((endX - startX) * i) / 5,
        y: startY + ((endY - startY) * i) / 5,
        buttons: 1,
      });
      await sleep(10);
    }
    await this._mouse('mouseReleased', { x: endX, y: endY, button: 'left', clickCount: 1, buttons: 0 });
  }

  async mouseDown(button = 'left') {
    const pos = this._lastMousePos || { x: 0, y: 0 };
    await this._mouse('mousePressed', { x: pos.x, y: pos.y, button, clickCount: 1, buttons: buttonMask(button) });
  }

  async mouseUp(button = 'left') {
    const pos = this._lastMousePos || { x: 0, y: 0 };
    await this._mouse('mouseReleased', { x: pos.x, y: pos.y, button, clickCount: 1, buttons: 0 });
  }

  /* ------------------------------------------------------------------ */
  /*                              closing                               */
  /* ------------------------------------------------------------------ */

  async bringToFront() {
    await this.browser.activateTarget(this.targetId).catch(() => {});
    await this.send('Page.bringToFront').catch(() => {});
  }

  async close() {
    if (this.closed) return;
    await this.browser.closePage(this);
    this._markClosed();
  }

  requests() {
    return [...this._requests.values()];
  }

  clearRequests() {
    this._requests.clear();
  }
}

/* ====================================================================== */
/*                      ref-based locator (snapshot)                      */
/* ====================================================================== */

export class RefLocator {
  constructor(page, info, description) {
    this.page = page;
    this.info = info;
    this.description = description || info.description || '';
    this.backendNodeId = info.backendNodeId;
    this._target = { backendNodeId: info.backendNodeId };
  }

  get role() {
    return this.info.role;
  }

  get name() {
    return this.info.name;
  }

  async click(options = {}) {
    await this.page.clickTarget(this._target, {
      button: options.button || 'left',
      clickCount: 1,
      modifiers: options.modifiers || [],
      timeout: options.timeout,
    });
  }

  async dblclick(options = {}) {
    await this.page.clickTarget(this._target, {
      button: options.button || 'left',
      clickCount: 2,
      modifiers: options.modifiers || [],
      timeout: options.timeout,
    });
  }

  async fill(text) {
    await this.page.fillTarget(this._target, text);
  }

  async pressSequentially(text) {
    await this.page.typeTarget(this._target, text);
  }

  async press(key) {
    await this.page.pressTarget(this._target, key);
  }

  async selectOption(selection) {
    return await this.page.selectOptionTarget(this._target, selection);
  }

  async setChecked(checked) {
    return await this.page.setCheckedTarget(this._target, checked);
  }

  async hover() {
    await this.page.hoverTarget(this._target);
  }

  async dragTo(other) {
    await this.page.dragTargets(this._target, other._target);
  }

  async inputValue() {
    return await this.page.inputValueTarget(this._target);
  }

  async isChecked() {
    return await this.page.isCheckedTarget(this._target);
  }

  async textContent() {
    return await this.page.textContentTarget(this._target);
  }

  async isVisible() {
    return await this.page.isVisibleTarget(this._target);
  }

  async _evaluateFunction(fnDeclaration) {
    return await this.page.evaluateOnBackendNode(this.backendNodeId, fnDeclaration);
  }

  async evaluate(fnDeclaration, arg) {
    const objectId = await this.page.objectIdForBackend(this.backendNodeId);
    const result = await this.page.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: fnDeclaration,
        arguments: [{ objectId }, { value: arg }],
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      { timeout: this.page.config.timeoutAction }
    );
    if (result.exceptionDetails) throw new Error(exceptionMessage(result.exceptionDetails));
    return result.result?.value;
  }

  async screenshot(options = {}) {
    return await this.page.elementScreenshot(this.backendNodeId, options);
  }

  /** Sub-locator searching by text inside this element (used by verify_list_visible). */
  getByText(text) {
    const parent = this;
    return {
      async count() {
        return await parent.page.countTextIn(parent._target, text);
      },
      async textContent() {
        return await parent.page.textIn(parent._target, text);
      },
    };
  }

  async count() {
    try {
      await this.page.objectIdForBackend(this.backendNodeId);
      return 1;
    } catch {
      return 0;
    }
  }
}
