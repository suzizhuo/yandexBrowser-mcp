#!/usr/bin/env node
/** Fast unit checks that do not launch a browser. */
import assert from 'node:assert/strict';
import {
  loadConfig,
  defaultRealProfileDir,
  ALL_CAPS,
} from '../src/config.js';
import { explainLaunchError, findYandexExecutable } from '../src/yandex.js';
import { normalizeUrl, parseViewport, waitWithTimeout, formatObject } from '../src/utils.js';

let passed = 0;
function ok(label, cond, detail = '') {
  assert.ok(cond, `${label}${detail ? ': ' + detail : ''}`);
  passed++;
  console.log(`✓ ${label}`);
}

/* config */
{
  const { config } = loadConfig([], {});
  ok('default config is headless + isolated', config.headless === true && config.userDataDir === null && !config.cdpEndpoint);
  ok('default caps include all', ALL_CAPS.every((c) => config.caps.includes(c)));

  const { config: c2 } = loadConfig(
    ['--headed', '--viewport', '1440x900', '--settle-ms', '100', '--no-sandbox', '--executable-path', '/tmp/yandex', '--caps', 'core,pdf'],
    {}
  );
  ok('CLI --headed sets headless=false', c2.headless === false);
  ok('CLI --viewport parses', c2.viewport.width === 1440 && c2.viewport.height === 900);
  ok('CLI numeric parses', c2.settleMs === 100);
  ok('CLI --no-sandbox disables sandbox', c2.chromiumSandbox === false);
  ok('CLI --executable-path sets path', c2.executablePath === '/tmp/yandex');
  ok('CLI --caps filters + keeps core', c2.caps.join(',') === 'core,pdf');

  const { config: c3 } = loadConfig([], {
    YANDEX_HEADLESS: '0',
    YANDEX_CDP_ENDPOINT: 'http://127.0.0.1:9222',
    YANDEX_SETTLE_MS: '50',
    YANDEX_ISOLATED: 'true',
    YANDEX_USER_DATA_DIR: '/tmp/x',
  });
  ok('ENV YANDEX_HEADLESS=0 -> headed', c3.headless === false);
  ok('ENV CDP endpoint', c3.cdpEndpoint === 'http://127.0.0.1:9222');
  ok('ENV settle', c3.settleMs === 50);
  ok('--isolated clears user data dir', c3.isolated === true && c3.userDataDir === null);

  const { config: c4 } = loadConfig(['--user-data-dir=default'], {});
  ok('--user-data-dir=default resolves real profile', c4.userDataDir === defaultRealProfileDir());

  ok('unknown flag throws', (() => {
    try {
      loadConfig(['--nope'], {});
      return false;
    } catch {
      return true;
    }
  })());
  ok('--help short circuits', loadConfig(['--help'], {}).help === true);
  ok('--version short circuits', loadConfig(['--version'], {}).version === true);
}

/* yandex error translation */
{
  const e1 = explainLaunchError(new Error('ProcessSingleton: profile is already in use'), { userDataDir: '/x' });
  ok('profile-in-use error is translated', /already in use/i.test(e1.message) && /Original error/.test(e1.message));
  const e2 = explainLaunchError(new Error("Executable doesn't exist at /bad"), {});
  ok('missing executable translated', /Failed to launch Yandex Browser/.test(e2.message));
  const e3 = explainLaunchError(new Error('boom'), {});
  ok('other errors preserved', e3.message === 'boom');
  if (process.platform === 'darwin') {
    const exe = findYandexExecutable();
    ok('auto-detects installed Yandex', exe.includes('Yandex'));
  }
}

/* utils */
{
  ok('normalizeUrl adds https', normalizeUrl('example.com') === 'https://example.com');
  ok('normalizeUrl keeps scheme', normalizeUrl('http://a.b/c') === 'http://a.b/c');
  ok('normalizeUrl keeps data:', normalizeUrl('data:text/html,<p>x</p>').startsWith('data:'));
  ok('parseViewport null', parseViewport(null) === null && parseViewport('') === null);
  ok('parseViewport parses', parseViewport('800x600').width === 800);
  ok('formatObject omits undefined', formatObject({ a: 1, b: undefined }, '', 'oneline') === '{ "a": 1 }');
  ok('waitWithTimeout times out', (await waitWithTimeout(new Promise(() => {}), 30)) === false);
  ok('waitWithTimeout resolves', (await waitWithTimeout(Promise.resolve(1), 100)) === true);
}

console.log(`\nAll ${passed} unit checks passed.`);
