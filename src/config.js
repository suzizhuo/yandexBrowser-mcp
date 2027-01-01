import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseList, parseViewport } from './utils.js';

export const VERSION = '1.0.0';
export const ALL_CAPS = ['core', 'pdf', 'vision', 'testing', 'tracing'];

export function defaultOutputDir() {
  return process.env.YANDEX_OUTPUT_DIR
    ? path.resolve(process.env.YANDEX_OUTPUT_DIR)
    : path.join(os.homedir(), '.yandex-browser-mcp', 'output');
}

/** Location of the real Yandex Browser profile directory (Chromium "User Data"). */
export function defaultRealProfileDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Yandex', 'YandexBrowser');
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Yandex', 'YandexBrowser', 'User Data');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'yandex-browser');
}

export function defaultConfig() {
  return {
    headless: true,
    executablePath: null,
    userDataDir: null,
    profileDirectory: null,
    isolated: false,
    cdpEndpoint: null,
    outputDir: defaultOutputDir(),
    viewport: null,
    timeoutAction: 5000,
    timeoutNavigation: 60000,
    proxyServer: null,
    proxyBypass: null,
    userAgent: null,
    ignoreHTTPSErrors: false,
    chromiumSandbox: true,
    blockServiceWorkers: false,
    storageState: null,
    grantPermissions: [],
    initScripts: [],
    caps: [...ALL_CAPS],
    prewarm: true,
    imageResponses: 'allow',
    // Performance tuning
    settleMs: 250,
    requestTimeoutMs: 10000,
    navLoadWaitMs: 5000,
    closeTimeoutMs: 2000,
    debug: process.env.YANDEX_MCP_DEBUG === '1' || process.env.YANDEX_MCP_DEBUG === 'true',
  };
}

const BOOLEAN_KEYS = new Set([
  'headless',
  'isolated',
  'ignoreHTTPSErrors',
  'chromiumSandbox',
  'blockServiceWorkers',
  'prewarm',
  'debug',
]);

const NUMBER_KEYS = new Set([
  'timeoutAction',
  'timeoutNavigation',
  'settleMs',
  'requestTimeoutMs',
  'navLoadWaitMs',
  'closeTimeoutMs',
]);

const LIST_KEYS = new Set(['caps', 'grantPermissions', 'initScripts']);

function camelCase(flag) {
  return flag.replace(/-([a-zA-Z])/g, (_, c) => c.toUpperCase());
}

function setValue(config, key, raw) {
  if (key === 'viewport') {
    config.viewport = parseViewport(raw);
  } else if (key === 'noSandbox') {
    config.chromiumSandbox = !toBoolean(raw, true);
  } else if (key === 'noPrewarm') {
    config.prewarm = !toBoolean(raw, true);
  } else if (key === 'headed') {
    config.headless = false;
  } else if (key === 'sandbox') {
    config.chromiumSandbox = toBoolean(raw, true);
  } else if (BOOLEAN_KEYS.has(key)) {
    config[key] = toBoolean(raw, true);
  } else if (NUMBER_KEYS.has(key)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid number for --${key}: ${raw}`);
    config[key] = n;
  } else if (LIST_KEYS.has(key)) {
    if (key === 'initScripts') {
      config.initScripts = [...(config.initScripts || []), path.resolve(String(raw))];
    } else if (key === 'caps') {
      config.caps = parseList(raw);
    } else {
      config.grantPermissions = parseList(raw);
    }
  } else if (key in config) {
    config[key] = raw;
  } else {
    throw new Error(`Unknown option --${key}`);
  }
}

function toBoolean(raw, defaultIfEmpty) {
  if (raw === undefined) return defaultIfEmpty;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).toLowerCase();
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on' || s === '') return true;
  return true;
}

function parseArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    let key;
    let value;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      // Boolean switches never consume the next token unless it is a value for known value options.
      if (next !== undefined && !next.startsWith('--') && !BOOLEAN_SWITCHES.has(key)) {
        value = next;
        i++;
      }
    }
    out.push([key, value]);
  }
  return out;
}

const BOOLEAN_SWITCHES = new Set([
  'headed',
  'headless',
  'isolated',
  'ignore-https-errors',
  'no-sandbox',
  'block-service-workers',
  'no-prewarm',
  'prewarm',
  'debug',
]);

function envConfig(env) {
  const cfg = {};
  const map = {
    YANDEX_HEADLESS: 'headless',
    YANDEX_EXECUTABLE_PATH: 'executablePath',
    YANDEX_PATH: 'executablePath',
    YANDEX_USER_DATA_DIR: 'userDataDir',
    YANDEX_PROFILE_DIRECTORY: 'profileDirectory',
    YANDEX_ISOLATED: 'isolated',
    YANDEX_CDP_ENDPOINT: 'cdpEndpoint',
    YANDEX_OUTPUT_DIR: 'outputDir',
    YANDEX_VIEWPORT: 'viewport',
    YANDEX_TIMEOUT_ACTION: 'timeoutAction',
    YANDEX_TIMEOUT_NAVIGATION: 'timeoutNavigation',
    YANDEX_PROXY_SERVER: 'proxyServer',
    YANDEX_PROXY_BYPASS: 'proxyBypass',
    YANDEX_USER_AGENT: 'userAgent',
    YANDEX_IGNORE_HTTPS_ERRORS: 'ignoreHTTPSErrors',
    YANDEX_NO_SANDBOX: 'noSandbox',
    YANDEX_BLOCK_SERVICE_WORKERS: 'blockServiceWorkers',
    YANDEX_STORAGE_STATE: 'storageState',
    YANDEX_GRANT_PERMISSIONS: 'grantPermissions',
    YANDEX_CAPS: 'caps',
    YANDEX_PREWARM: 'prewarm',
    YANDEX_SETTLE_MS: 'settleMs',
    YANDEX_REQUEST_WAIT_MS: 'requestTimeoutMs',
    YANDEX_NAV_LOAD_WAIT_MS: 'navLoadWaitMs',
    YANDEX_CLOSE_TIMEOUT_MS: 'closeTimeoutMs',
    YANDEX_IMAGE_RESPONSES: 'imageResponses',
    YANDEX_MCP_DEBUG: 'debug',
  };
  for (const [envName, key] of Object.entries(map)) {
    const raw = env[envName];
    if (raw === undefined || raw === '') continue;
    if (key === 'noSandbox') cfg.chromiumSandbox = !toBoolean(raw, true);
    else if (LIST_KEYS.has(key)) setValue(cfg, key, raw);
    else if (key === 'viewport' || BOOLEAN_KEYS.has(key) || NUMBER_KEYS.has(key)) setValue(cfg, key, raw);
    else cfg[key] = key === 'outputDir' || key === 'storageState' ? path.resolve(raw) : raw;
  }
  return cfg;
}

/**
 * Resolve the final configuration from defaults, optional JSON config file,
 * environment variables and CLI flags (CLI wins).
 */
export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  const config = defaultConfig();

  // --help / --version short-circuit before validating other flags.
  if (argv.includes('--help') || argv.includes('-h')) return { help: true, config };
  if (argv.includes('--version') || argv.includes('-v')) return { version: true, config };

  // Pre-scan for --config so file values sit under env/CLI.
  let configFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) configFile = argv[i + 1];
    else if (argv[i].startsWith('--config=')) configFile = argv[i].slice('--config='.length);
  }
  if (configFile) {
    const filePath = path.resolve(configFile);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const [k, v] of Object.entries(parsed)) {
      if (k === 'viewport') config.viewport = parseViewport(v);
      else if (k in config) config[k] = v;
      else throw new Error(`Unknown config key "${k}" in ${filePath}`);
    }
  }

  Object.assign(config, envConfig(env));

  for (const [flag, value] of parseArgs(argv)) {
    const key = camelCase(flag);
    if (key === 'config') continue;
    setValue(config, key, value);
  }

  // Normalise derived values
  config.outputDir = path.resolve(config.outputDir);
  if (config.userDataDir === 'default' || config.userDataDir === 'real' || config.userDataDir === 'real-profile') {
    config.userDataDir = defaultRealProfileDir();
  } else if (config.userDataDir) {
    config.userDataDir = path.resolve(config.userDataDir);
  }
  if (config.storageState) config.storageState = path.resolve(config.storageState);
  if (config.isolated) config.userDataDir = null;
  if (config.cdpEndpoint) config.headless = false; // meaningless when attaching

  const allCaps = new Set(ALL_CAPS);
  config.caps = parseList(config.caps)
    .map((c) => c.toLowerCase())
    .filter((c) => allCaps.has(c));
  config.caps = [...new Set(['core', ...config.caps])];
  config.imageResponses = config.imageResponses === 'omit' ? 'omit' : 'allow';

  return { config, help: false, version: false };
}

export function usage() {
  return `yandex-browser-mcp ${VERSION} — MCP server for automating Yandex Browser (pure CDP)

Usage: node src/index.js [options]

Browser:
  --executable-path <path>        Path to Yandex Browser executable (auto-detected by default)
  --headed                        Show the browser window (default: headless)
  --headless                      Run headless (default)
  --user-data-dir <dir|default>   Use a persistent profile (e.g. "default" for the real Yandex profile)
  --profile-directory <name>      Chromium profile directory inside --user-data-dir (e.g. "Default")
  --isolated                      Force an isolated profile even if --user-data-dir is set
  --cdp-endpoint <url>            Attach to a running Yandex started with --remote-debugging-port
  --viewport <WxH>                Viewport size, e.g. 1280x720 (default: browser window size)
  --proxy-server <url>            Proxy server, e.g. http://127.0.0.1:7890
  --proxy-bypass <list>           Comma separated proxy bypass domains
  --user-agent <ua>               Override User-Agent
  --ignore-https-errors           Ignore TLS errors
  --no-sandbox                    Disable the Chromium sandbox
  --block-service-workers         Block service workers
  --storage-state <path>          Load cookies/localStorage from a storage state JSON
  --grant-permissions <list>      Comma separated browser permissions to grant
  --init-script <path>            Add an init script (repeatable)

Performance:
  --no-prewarm                    Do not launch/connect to Yandex at server startup
  --settle-ms <ms>                Post-action settle delay (default 250ms)
  --request-wait-ms <ms>          Max time to wait for in-flight requests after an action (default 10000)
  --nav-load-wait-ms <ms>         Max wait for "load" state after DOMContentLoaded (default 5000)
  --close-timeout-ms <ms>         Graceful close timeout before force kill (default 2000)
  --timeout-action <ms>           Per-action timeout (default 5000)
  --timeout-navigation <ms>       Navigation timeout (default 60000)
  --image-responses <allow|omit>  Whether screenshots are returned inline (default allow)

Tools / output:
  --caps <list>                   Comma separated capabilities: core,pdf,vision,testing,tracing (default all)
  --output-dir <dir>              Directory for screenshots, PDFs, traces and downloads
                                  (default ~/.yandex-browser-mcp/output)

Other:
  --config <path>                 JSON config file with the same option names
  --debug                         Verbose logs to stderr (never stdout)
  --version, --help

Environment variables mirror the options (e.g. YANDEX_HEADLESS=0, YANDEX_PATH,
YANDEX_USER_DATA_DIR, YANDEX_CDP_ENDPOINT, YANDEX_OUTPUT_DIR, YANDEX_CAPS, ...).
`;
}
