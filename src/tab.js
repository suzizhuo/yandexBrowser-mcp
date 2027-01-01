import { EventEmitter } from 'node:events';
import { Deferred, waitForCompletion } from './utils.js';

export const TabEvents = {
  modalState: 'modalState',
};

function formatConsoleEntry(entry) {
  const location = entry.url ? ` @ ${entry.url}:${entry.lineNumber || 0}` : '';
  return `[${String(entry.type || 'log').toUpperCase()}] ${entry.text}${location}`;
}

/**
 * A browser tab: tracks console messages, network requests, modal states
 * (dialogs / file choosers) and produces page snapshots for responses.
 */
export class Tab extends EventEmitter {
  constructor(session, page) {
    super();
    this.session = session;
    this.page = page;
    this.closed = false;
    this.lastTitle = 'about:blank';

    /** @type {Array<{type:string,text:string,url:string,lineNumber:number,toString:()=>string}>} */
    this.consoleLog = [];
    this.recentConsoleLog = [];
    /** @type {Map<string, {requestId:string,method:string,url:string,resourceType:string,status?:number,statusText?:string,failed?:string}>} */
    this.requestLog = new Map();
    /** @type {Array<any>} */
    this.modalStates = [];
    this.needsFullSnapshot = false;

    page.on('console', (entry) => this._handleConsole(entry));
    page.on('pageerror', (entry) => this._handleConsole(entry));
    page.on('request', (info) => {
      this.requestLog.set(info.requestId, info);
    });
    page.on('response', (info) => {
      const existing = this.requestLog.get(info.requestId);
      if (existing) {
        existing.status = info.status;
        existing.statusText = info.statusText;
      }
    });
    page.on('requestfailed', (info) => {
      const existing = this.requestLog.get(info.requestId);
      if (existing) existing.failed = info.errorText || 'failed';
    });
    page.on('close', () => this._onClose());
    page.on('dialog', (dialog) => {
      const handle = {
        type: () => dialog.type,
        message: () => dialog.message,
        defaultPrompt: () => dialog.defaultPrompt,
        accept: (promptText) => this.page.handleDialog(true, promptText),
        dismiss: () => this.page.handleDialog(false),
      };
      this.setModalState({
        type: 'dialog',
        description: `"${dialog.type}" dialog with message "${dialog.message}"`,
        dialog: handle,
        clearedBy: 'browser_handle_dialog',
      });
    });
    page.on('filechooser', (chooser) => {
      this.setModalState({
        type: 'fileChooser',
        description: 'File chooser',
        fileChooser: {
          mode: chooser.mode,
          setFiles: (paths) => this.page.setFiles(chooser.backendNodeId, paths),
        },
        clearedBy: 'browser_file_upload',
      });
    });

    this.initialized = Promise.resolve();
  }

  /* ----------------------------- console ----------------------------- */

  _handleConsole(entry) {
    const record = {
      type: entry.type || 'log',
      text: entry.text || '',
      url: entry.url || '',
      lineNumber: entry.lineNumber ?? 0,
    };
    record.toString = () => formatConsoleEntry(record);
    this.consoleLog.push(record);
    this.recentConsoleLog.push(record);
  }

  consoleMessages(type) {
    return type ? this.consoleLog.filter((m) => m.type === type) : this.consoleLog;
  }

  /* ----------------------------- network ----------------------------- */

  requests() {
    return [...this.requestLog.values()];
  }

  clearConsoleAndRequests() {
    this.consoleLog.length = 0;
    this.recentConsoleLog.length = 0;
    this.requestLog.clear();
    this.page.clearRequests?.();
  }

  /* ----------------------------- modals ----------------------------- */

  setModalState(state) {
    this.modalStates.push(state);
    this.emit(TabEvents.modalState, state);
  }

  clearModalState(state) {
    this.modalStates = this.modalStates.filter((s) => s !== state);
  }

  modalStatesMarkdown() {
    const lines = ['### Modal state'];
    if (!this.modalStates.length) {
      lines.push('- There is no modal state present');
      return lines;
    }
    for (const state of this.modalStates) {
      lines.push(`- [${state.description}]: can be handled by the "${state.clearedBy}" tool`);
    }
    return lines;
  }

  async raceAgainstModalStates(action) {
    if (this.modalStates.length) return this.modalStates;
    const deferred = new Deferred();
    const listener = (state) => deferred.resolve([state]);
    this.once(TabEvents.modalState, listener);
    try {
      return await Promise.race([action().then(() => []), deferred.promise]);
    } finally {
      this.off(TabEvents.modalState, listener);
    }
  }

  /* ----------------------------- lifecycle ----------------------------- */

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    this.clearConsoleAndRequests();
    this.session._onPageClosed(this);
  }

  /* ----------------------------- navigation ----------------------------- */

  async navigate(url) {
    this.clearConsoleAndRequests();
    await this.page.navigate(url);
  }

  async waitForLoadState(state, options) {
    await this.page.waitForLoadState(state, options);
  }

  async updateTitle() {
    if (this.closed) return;
    try {
      await this.raceAgainstModalStates(async () => {
        this.lastTitle = await this.page.title();
      });
    } catch {
      /* keep cached title */
    }
  }

  /* ----------------------------- snapshot ----------------------------- */

  async captureSnapshot() {
    let snapshot;
    const modalStates = await this.raceAgainstModalStates(async () => {
      const snap = await this.page.snapshot();
      const title = await this.page.title().catch(() => this.lastTitle);
      snapshot = {
        url: this.page.currentUrl(),
        title,
        ariaSnapshot: snap.full,
        ariaSnapshotDiff: this.needsFullSnapshot ? undefined : snap.incremental,
        modalStates: [],
        consoleMessages: this.recentConsoleLog.splice(0),
        downloads: this.session.takeRecentDownloads(),
      };
      this.lastTitle = title;
    });
    if (snapshot) {
      this.needsFullSnapshot = false;
      return snapshot;
    }
    this.needsFullSnapshot = true;
    return {
      url: this.closed ? '' : this.page.currentUrl(),
      title: this.lastTitle,
      ariaSnapshot: '',
      modalStates,
      consoleMessages: [],
      downloads: [],
    };
  }

  /* ----------------------------- refs ----------------------------- */

  async refLocator(params) {
    return (await this.refLocators([params]))[0];
  }

  async refLocators(paramsList) {
    return Promise.all(
      paramsList.map(async (param) => {
        try {
          return await this.page.createRefLocator(param.ref, param.element);
        } catch (error) {
          const message = String(error?.message || error);
          if (message.startsWith('Ref ')) throw new Error(message);
          throw new Error(
            `Ref ${param.ref} not found in the current page snapshot. Try capturing a new snapshot with browser_snapshot. (${message})`
          );
        }
      })
    );
  }

  /* ----------------------------- action settle ----------------------------- */

  async waitForCompletion(callback) {
    const cfg = this.session.config;
    return this.raceAgainstModalStates(() =>
      waitForCompletion(this, callback, {
        requestTimeoutMs: cfg.requestTimeoutMs,
        loadTimeoutMs: cfg.navLoadWaitMs,
        settleMs: cfg.settleMs,
      })
    );
  }
}
