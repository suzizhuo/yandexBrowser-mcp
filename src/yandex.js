import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXECUTABLE_NAMES =
  process.platform === 'win32'
    ? ['browser.exe', 'yandex.exe']
    : ['Yandex', 'yandex-browser', 'yandex-browser-stable', 'yandex'];

function isExecutableFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function yandexCandidates() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [
      '/Applications/Yandex.app/Contents/MacOS/Yandex',
      path.join(home, 'Applications/Yandex.app/Contents/MacOS/Yandex'),
      '/Applications/Yandex Browser.app/Contents/MacOS/Yandex',
      path.join(home, 'Applications/Yandex Browser.app/Contents/MacOS/Yandex'),
    ];
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    return [
      path.join(local, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe'),
      path.join(programFiles, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe'),
      path.join(programFilesX86, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe'),
    ];
  }
  return [
    '/usr/bin/yandex-browser',
    '/usr/bin/yandex-browser-stable',
    '/usr/bin/yandex-browser-beta',
    '/opt/yandex/browser/yandex-browser',
    '/opt/yandex/browser-beta/yandex-browser',
    '/snap/bin/yandex-browser',
  ];
}

/** Locate the Yandex Browser executable. Throws a helpful error when missing. */
export function findYandexExecutable(explicitPath) {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (isExecutableFile(resolved)) return resolved;
    throw new Error(
      `Yandex Browser executable not found or not executable: ${resolved}\n` +
        `Check --executable-path / YANDEX_PATH.`
    );
  }
  for (const candidate of yandexCandidates()) {
    if (isExecutableFile(candidate)) return candidate;
  }
  // Last resort: search PATH.
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of EXECUTABLE_NAMES) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  throw new Error(
    'Yandex Browser was not found on this machine.\n' +
      'Install Yandex Browser or pass --executable-path <path> (env YANDEX_PATH).\n' +
      'Searched:\n  ' +
      yandexCandidates().join('\n  ')
  );
}

/**
 * When launching with a persistent profile that is currently used by another
 * Yandex process, Chromium refuses to start (ProcessSingleton / SingletonLock).
 * Translate that into a clear, actionable message.
 */
export function explainLaunchError(error, config) {
  const msg = String(error?.message || error);
  if (/ProcessSingleton|SingletonLock|already in use for|profile.*in use|Device or resource busy/i.test(msg)) {
    return new Error(
      `The Yandex profile is already in use by another Yandex Browser process${
        config?.userDataDir ? ` (${config.userDataDir})` : ''
      }.\n` +
        'Fix one of these:\n' +
        '  1. Quit Yandex Browser, then retry; or\n' +
        '  2. Use the default isolated mode (omit --user-data-dir); or\n' +
        '  3. Copy the profile directory and point --user-data-dir at the copy; or\n' +
        '  4. Start Yandex with --remote-debugging-port=9222 and use --cdp-endpoint http://127.0.0.1:9222.\n' +
        `Original error: ${msg}`
    );
  }
  if (/Executable doesn't exist|Failed to launch/i.test(msg)) {
    return new Error(
      `Failed to launch Yandex Browser: ${msg}\n` +
        'Verify the executable path with --executable-path / YANDEX_PATH.'
    );
  }
  return error instanceof Error ? error : new Error(msg);
}
