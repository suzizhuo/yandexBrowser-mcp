import { EventEmitter } from 'node:events';

/**
 * Minimal Chrome DevTools Protocol client over the WebSocket built into
 * Node.js (>= 22). Uses the browser-level endpoint with flattened target
 * sessions: every command carries an optional sessionId.
 */
export class CdpConnection extends EventEmitter {
  constructor(ws) {
    super();
    this._ws = ws;
    this._nextId = 1;
    this._pending = new Map();
    this._closed = false;

    ws.addEventListener('message', (event) => this._onMessage(event));
    ws.addEventListener('close', () => this._onClose());
    ws.addEventListener('error', () => {
      if (this._closed) return;
      this.emit('wsError', new Error('CDP WebSocket error'));
    });
  }

  static async connect(url, { timeout = 15000 } = {}) {
    if (typeof WebSocket !== 'function') {
      throw new Error(
        'This Node.js runtime has no built-in WebSocket (requires Node.js >= 22). ' +
          `Current version: ${process.version}. Upgrade Node.js to use the pure CDP server.`
      );
    }
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      throw new Error(`Invalid CDP WebSocket URL ${url}: ${error?.message || error}`);
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`Timed out connecting to CDP endpoint ${url}`));
      }, timeout);
      timer.unref?.();
      ws.addEventListener(
        'open',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      ws.addEventListener(
        'error',
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Could not connect to CDP endpoint ${url}`));
        },
        { once: true }
      );
    });
    return new CdpConnection(ws);
  }

  _onMessage(event) {
    let message;
    try {
      const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const pending = this._pending.get(message.id);
      if (!pending) return;
      this._pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        const err = new Error(`${message.error.message} (${message.error.code}) while calling ${pending.method}`);
        err.code = message.error.code;
        pending.reject(err);
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (message.method) {
      // Listener exceptions must never break the protocol reader.
      try {
        if (this.listenerCount(message.method)) this.emit(message.method, message.params || {}, message.sessionId);
        if (this.listenerCount('event')) this.emit('event', message);
      } catch (error) {
        this.emit('wsError', error);
      }
    }
  }

  _onClose() {
    if (this._closed) return;
    this._closed = true;
    for (const pending of this._pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`CDP connection closed while waiting for ${pending.method}`));
    }
    this._pending.clear();
    this.emit('disconnected');
  }

  /**
   * Send a CDP command.
   * @param {string} method
   * @param {object} params
   * @param {string|undefined} sessionId flattened target session
   * @param {{timeout?: number}} options timeout 0 disables the timer
   */
  send(method, params = {}, sessionId, { timeout = 30000 } = {}) {
    if (this._closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = this._nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeout > 0) {
        timer = setTimeout(() => {
          if (this._pending.delete(id)) {
            reject(new Error(`CDP command timed out after ${timeout}ms: ${method}`));
          }
        }, timeout);
        timer.unref?.();
      }
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._ws.send(JSON.stringify(message));
      } catch (error) {
        if (timer) clearTimeout(timer);
        this._pending.delete(id);
        reject(error);
      }
    });
  }

  async close() {
    if (this._closed) return;
    try {
      this._ws.close();
    } catch {
      /* ignore */
    }
    // Give the close handshake a moment, then finalize locally.
    await new Promise((resolve) => setTimeout(resolve, 50));
    this._onClose();
  }

  get closed() {
    return this._closed;
  }
}
