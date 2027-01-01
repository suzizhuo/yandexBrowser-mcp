import fs from 'node:fs';
import path from 'node:path';
import { CdpBrowser } from './cdp/browser.js';
import { Tab } from './tab.js';
import { explainLaunchError, findYandexExecutable } from './yandex.js';
import { VERSION } from './config.js';

/**
 * Session owns the Yandex Browser connection (launched or CDP-attached), its
 * tabs and output files. One session lives for the whole MCP server process so
 * the browser stays warm between tool calls.
 */
export class Session {
  constructor(config) {
    this.config = config;
    this.tabs = [];
    this.currentTab = undefined;
    this.tracing = false;
    this._browser = undefined;
    this._browserPromise = undefined;
    this._disposed = false;
    this._executable = undefined;
    this._executableError = undefined;
  }

  log(...args) {
    if (this.config.debug) console.error('[yandex-mcp]', ...args);
  }

  /* ----------------------------- mode / executable ----------------------------- */

  mode() {
    if (this.config.cdpEndpoint) return 'cdp';
    if (this.config.userDataDir) return 'persistent';
    return 'isolated';
  }

  executablePath() {
    if (this._executable) return this._executable;
    if (this._executableError) throw this._executableError;
    try {
      this._executable = findYandexExecutable(this.config.executablePath);
      return this._executable;
    } catch (error) {
      this._executableError = error;
      throw error;
    }
  }

  /* ----------------------------- browser lifecycle ----------------------------- */

  async ensureBrowser() {
    if (this._browser && this._browser.isConnected()) return this._browser;
    if (!this._browserPromise) {
      const mode = this.mode();
      const executablePath = mode === 'cdp' ? null : this.executablePath();
      const promise = CdpBrowser.create({ config: this.config, executablePath })
        .then((browser) => {
          if (this._browserPromise !== promise) {
            browser.close().catch(() => {});
            return browser;
          }
          this._browser = browser;
          this._browserPromise = undefined;
          browser.on('page', (page) => {
            if (this._browser === browser) this._registerPage(page);
          });
          browser.on('disconnected', () => {
            if (this._browser === browser) this._handleBrowserGone(browser);
          });
          for (const page of browser.pages()) this._registerPage(page);
          if (this.tabs.length && !this.currentTab) this.currentTab = this.tabs[this.tabs.length - 1];
          return browser;
        })
        .catch((error) => {
          if (this._browserPromise === promise) this._browserPromise = undefined;
          throw explainLaunchError(error, this.config);
        });
      this._browserPromise = promise;
    }
    return await this._browserPromise;
  }

  _handleBrowserGone(browser) {
    if (this._browser !== browser) return;
    this._browser = undefined;
    this._browserPromise = undefined;
    this.tracing = false;
    for (const tab of this.tabs) tab.closed = true;
    this.tabs = [];
    this.currentTab = undefined;
    this.log('browser disconnected');
  }

  async closeBrowserContext() {
    const browser = this._browser;
    this._browser = undefined;
    this._browserPromise = undefined;
    this.tracing = false;
    if (browser) {
      try {
        await browser.close();
      } catch (error) {
        this.log('close error:', error?.message || error);
      }
    }
    for (const tab of this.tabs) tab.closed = true;
    this.tabs = [];
    this.currentTab = undefined;
  }

  /* ----------------------------- tabs ----------------------------- */

  _findTab(page) {
    return this.tabs.find((tab) => tab.page === page);
  }

  _registerPage(page) {
    const existing = this._findTab(page);
    if (existing) return existing;
    const tab = new Tab(this, page);
    this.tabs.push(tab);
    if (!this.currentTab) this.currentTab = tab;
    return tab;
  }

  _onPageClosed(tab) {
    const index = this.tabs.indexOf(tab);
    if (index === -1) return;
    this.tabs.splice(index, 1);
    if (this.currentTab === tab) {
      // Keep the browser warm even when the last tab closes; the next action
      // creates a new page instantly.
      this.currentTab = this.tabs[Math.min(index, this.tabs.length - 1)];
    }
  }

  currentTabOrDie() {
    if (!this.currentTab || this.currentTab.closed) {
      throw new Error(
        'No open pages available. Use the "browser_navigate" tool to navigate to a page first.'
      );
    }
    return this.currentTab;
  }

  async ensureTab() {
    const browser = await this.ensureBrowser();
    if (this.currentTab && !this.currentTab.closed) return this.currentTab;
    const page = await browser.newPage();
    const tab = this._findTab(page) || this._registerPage(page);
    this.currentTab = tab;
    await tab.initialized;
    return tab;
  }

  async newTab() {
    const browser = await this.ensureBrowser();
    const page = await browser.newPage();
    const tab = this._findTab(page) || this._registerPage(page);
    this.currentTab = tab;
    await tab.initialized;
    return tab;
  }

  async selectTab(index) {
    const tab = this.tabs[index];
    if (!tab) throw new Error(`Tab ${index} not found`);
    try {
      await tab.page.bringToFront();
    } catch {
      /* bringToFront is best-effort */
    }
    this.currentTab = tab;
    return tab;
  }

  async closeTab(index) {
    const tab = index === undefined ? this.currentTab : this.tabs[index];
    if (!tab) throw new Error(index === undefined ? 'No current tab to close' : `Tab ${index} not found`);
    const url = tab.page.currentUrl();
    await tab.page.close();
    return url;
  }

  /* ----------------------------- downloads ----------------------------- */

  takeRecentDownloads() {
    if (!this._browser) return [];
    return this._browser.takeRecentDownloads();
  }

  /* ----------------------------- tracing ----------------------------- */

  async startTracing() {
    const browser = await this.ensureBrowser();
    await browser.startTracing();
    this.tracing = true;
  }

  async stopTracing(tracePath) {
    const browser = this._browser;
    if (!browser || !this.tracing) {
      throw new Error('Tracing is not running. Use browser_start_tracing first.');
    }
    const bytes = await browser.stopTracing(tracePath);
    this.tracing = false;
    return bytes;
  }

  /* ----------------------------- files ----------------------------- */

  outputFile(fileName, { origin = 'llm' } = {}) {
    const dir = path.resolve(this.config.outputDir);
    let file;
    if (origin === 'llm') {
      const normalized = String(fileName).split('\\').join('/');
      file = path.resolve(dir, normalized);
      if (!(file === dir || file.startsWith(dir + path.sep))) {
        throw new Error(
          `Resolved file path ${file} is outside of the output directory ${dir}. Use relative file names to stay within the output directory.`
        );
      }
    } else {
      file = path.resolve(dir, String(fileName));
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return file;
  }

  /* ----------------------------- status / prewarm ----------------------------- */

  prewarm() {
    if (!this.config.prewarm) return;
    this.ensureBrowser()
      .then(() => this.log('prewarm complete'))
      .catch((error) => {
        // Keep the server alive; the error is reported on the first tool call.
        this.log('prewarm failed:', error?.message || error);
      });
  }

  statusInfo() {
    const browser = this._browser;
    let executablePath = this._executable;
    let executableError = this._executableError
      ? String(this._executableError.message || this._executableError).split('\n')[0]
      : undefined;
    if (!executablePath && !executableError && this.mode() !== 'cdp') {
      try {
        executablePath = findYandexExecutable(this.config.executablePath);
        this._executable = executablePath;
      } catch (error) {
        executableError = String(error.message || error).split('\n')[0];
      }
    }
    const mode = this.mode();
    return {
      name: 'yandex-browser-mcp',
      version: VERSION,
      mode,
      connected: Boolean(browser && browser.isConnected()),
      browserVersion: browser?.versionInfo?.product || null,
      userAgent: browser?.versionInfo?.userAgent || null,
      executablePath: executablePath || null,
      executableError,
      headless: mode === 'cdp' ? null : this.config.headless,
      userDataDir: this.config.userDataDir || null,
      cdpEndpoint: this.config.cdpEndpoint || null,
      outputDir: this.config.outputDir,
      tabs: this.tabs.map((tab, index) => ({
        index,
        current: tab === this.currentTab,
        title: tab.lastTitle,
        url: tab.closed ? '' : tab.page.currentUrl(),
      })),
      prewarm: this.config.prewarm,
      settleMs: this.config.settleMs,
      caps: this.config.caps,
      tracing: this.tracing,
      transport: 'cdp',
    };
  }

  async dispose() {
    if (this._disposed) return;
    this._disposed = true;
    try {
      await this.closeBrowserContext();
    } catch (error) {
      this.log('dispose error:', error?.message || error);
    }
  }
}
