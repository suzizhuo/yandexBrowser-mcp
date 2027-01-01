/**
 * Small shared helpers: deferred promises, timers, code formatting and the
 * post-action "wait until the page settles" algorithm (adapted from
 * Playwright MCP's waitForCompletion, tuned for lower latency).
 */

export class Deferred {
  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait up to `ms` for a promise; returns true when it fulfilled before the deadline. */
export async function waitWithTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function dateAsFileName(extension) {
  const date = new Date();
  return `page-${date.toISOString().replace(/[:.]/g, '-')}.${extension}`;
}

export function sanitizeForFilePath(name) {
  const sanitize = (s) => (s || '').replace(/[\x00-\x1F\x7F<>:"/\\|?*]+/g, '-').replace(/^\.+/, '');
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
  return sanitize(name.slice(0, name.length - ext.length)) + ext;
}

/** Quote a string as a JS single-quoted literal for the "Ran Playwright code" section. */
export function quote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
}

export function escapeWithQuotes(value, quoteChar = "'") {
  const json = JSON.stringify(String(value));
  if (quoteChar === "'") {
    return `'${json
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/'/g, "\\'")}'`;
  }
  return json;
}

/** Format a small plain object as JS source for code snippets. */
export function formatObject(value, indent = '', mode = 'multiline') {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatObject(v, indent, 'oneline')).join(', ')}]`;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (!entries.length) return '{}';
  if (mode === 'oneline') {
    return `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${formatObject(v, indent, 'oneline')}`).join(', ')} }`;
  }
  const inner = entries
    .map(([k, v]) => `${indent}  ${JSON.stringify(k)}: ${formatObject(v, indent + '  ', mode)}`)
    .join(',\n');
  return `{\n${inner}\n${indent}}`;
}

export function normalizeUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) throw new Error('URL must not be empty');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed; // has scheme (https:, data:, chrome:, file:, about:)
  if (trimmed.startsWith('//')) return 'https:' + trimmed;
  return 'https://' + trimmed;
}

export function parseViewport(value) {
  if (value === undefined || value === null || value === '' || value === 'null') return null;
  if (typeof value === 'object') return value;
  const match = String(value).match(/^(\d+)x(\d+)$/i);
  if (!match) throw new Error(`Invalid viewport "${value}". Use WIDTHxHEIGHT, e.g. 1280x720`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function parseList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.flatMap((v) => parseList(v));
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Wait for the page to "settle" after an action (pure CDP version).
 * - Watches requests triggered by the action until response headers arrive.
 * - If the main frame navigates, waits for the load state (bounded).
 * - Falls back after requestTimeoutMs and settles for settleMs.
 */
export async function waitForCompletion(
  tab,
  callback,
  { requestTimeoutMs = 10000, loadTimeoutMs = 5000, settleMs = 250 } = {}
) {
  const page = tab.page;
  const pending = new Set();
  let frameNavigated = false;
  let release = () => {};
  const barrier = new Promise((resolve) => {
    release = resolve;
  });

  const onRequest = (info) => {
    if (!info || !info.requestId) return;
    if (info.resourceType === 'WebSocket' || info.resourceType === 'EventSource') return;
    pending.add(info.requestId);
  };
  const onDone = (info) => {
    if (!info) return;
    if (pending.delete(info.requestId) && !pending.size) release();
  };
  const onFrameNavigated = (frame) => {
    if (frame && frame.parentId) return;
    frameNavigated = true;
    dispose();
    clearTimeout(timer);
    page.waitForLoadState('load', { timeout: loadTimeoutMs }).then(release, release);
  };
  const onTimeout = () => {
    dispose();
    release();
  };
  const dispose = () => {
    page.off('request', onRequest);
    page.off('response', onDone);
    page.off('requestfailed', onDone);
    page.off('framenavigated', onFrameNavigated);
    clearTimeout(timer);
  };
  page.on('request', onRequest);
  page.on('response', onDone);
  page.on('requestfailed', onDone);
  page.on('framenavigated', onFrameNavigated);
  const timer = setTimeout(onTimeout, requestTimeoutMs);

  try {
    const result = await callback();
    if (!pending.size && !frameNavigated) release();
    await barrier;
    if (settleMs > 0) await sleep(settleMs);
    return result;
  } finally {
    dispose();
  }
}
