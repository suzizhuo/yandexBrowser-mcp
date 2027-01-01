#!/usr/bin/env node
/**
 * Mode tests: persistent profile reuse, CDP attach, and (optionally) headed
 * force-close. Run with: node test/modes.mjs   (set YANDEX_TEST_HEADED=1 to
 * include the headed test, which briefly opens a visible Yandex window).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(projectRoot, 'src', 'index.js');
const YANDEX_EXE = ['/Applications/Yandex.app/Contents/MacOS/Yandex'].find((p) => fs.existsSync(p));
if (!YANDEX_EXE) {
  console.log('Yandex Browser not found at a known macOS path; skipping mode tests.');
  process.exit(0);
}

const html = `<!doctype html><html><head><title>Modes Test</title></head><body><h1>Modes Test</h1></body></html>`;
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html);
});
await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${httpServer.address().port}`;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yandex-mcp-modes-'));
const outputDir = path.join(tmpRoot, 'output');
fs.mkdirSync(outputDir, { recursive: true });

let passed = 0;
function ok(label, cond, detail = '') {
  if (!cond) {
    console.error(`\n✗ FAILED: ${label}${detail ? '\n' + String(detail).slice(0, 3000) : ''}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`✓ ${label}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000, interval = 250, label = 'condition') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(interval);
  }
  console.error(`[waitFor] TIMEOUT on "${label}" after ${timeout}ms; current pids: ${JSON.stringify(yandexMarkerPids())}`);
  throw new Error(`waitFor timed out after ${timeout}ms (${label})`);
}

function section(text, name) {
  const marker = `### ${name}\n`;
  const i = text.indexOf(marker);
  if (i === -1) return '';
  const rest = text.slice(i + marker.length);
  const next = rest.search(/\n### /);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

async function startServer(extraEnv = {}, args = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, ...args],
    cwd: projectRoot,
    env: {
      ...process.env,
      YANDEX_OUTPUT_DIR: outputDir,
      YANDEX_SETTLE_MS: '100',
      ...extraEnv,
    },
    stderr: process.env.YANDEX_TEST_VERBOSE ? 'inherit' : 'ignore',
  });
  const client = new Client({ name: 'yandex-mcp-modes-test', version: '1.0.0' });
  await client.connect(transport);
  const call = async (name, a = {}) => {
    const raw = await client.callTool({ name, arguments: a });
    const text = raw.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text || '')
      .join('\n');
    return { text, isError: Boolean(raw.isError), result: section(text, 'Result') };
  };
  return { client, call };
}

function yandexMarkerPids() {
  const ps = execFileSync('ps', ['axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  return ps
    .split('\n')
    .filter((line) => line.includes('--yandex-mcp-instance=') && /\/Contents\/MacOS\/Yandex(?: |$)/.test(line))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter(Boolean);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

try {
  // If a previous suite (smoke) left a marker Yandex behind, clean it before
  // starting so the per-section "no marker pids" waits are unambiguous.
  for (const pid of yandexMarkerPids()) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
  await sleep(300);

  /* ============================ A. persistent profile ============================ */
  console.log('\n--- A. persistent profile ---');
  const profileDir = path.join(tmpRoot, 'profile');
  {
    const s = await startServer({ YANDEX_USER_DATA_DIR: profileDir });
    const st = JSON.parse((await s.call('browser_status')).result);
    ok('persistent mode reported', st.mode === 'persistent' && st.userDataDir === profileDir, JSON.stringify(st));
    const nav = await s.call('browser_navigate', { url: base });
    ok('persistent navigate works', !nav.isError && nav.text.includes('Modes Test'), nav.text);
    const set = await s.call('browser_evaluate', {
      function: "() => { localStorage.setItem('persist-key', 'yes'); return 'set'; }",
    });
    ok('persistent localStorage set', set.result === '"set"', set.text);
    await s.client.close();
    await waitFor(() => yandexMarkerPids().length === 0, 15000, 250, 'persistent browser exits');
    ok('persistent browser exits and releases profile', true);
  }
  {
    const s = await startServer({ YANDEX_USER_DATA_DIR: profileDir });
    const nav = await s.call('browser_navigate', { url: base });
    ok('persistent relaunch navigate works', !nav.isError && nav.text.includes('Modes Test'), nav.text);
    const get = await s.call('browser_evaluate', { function: "() => localStorage.getItem('persist-key')" });
    ok('persistent profile remembered localStorage', get.result === '"yes"', get.text);
    await s.client.close();
    await waitFor(() => yandexMarkerPids().length === 0, 15000, 250, 'persistent browser exits');
  }

  /* ============================ B. CDP attach ============================ */
  console.log('\n--- B. CDP attach ---');
  const cdpPort = await freePort();
  const cdpProfile = path.join(tmpRoot, 'cdp-profile');
  const cdpChild = spawn(
    YANDEX_EXE,
    [
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${cdpProfile}`,
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  let cdpClient;
  try {
    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      return r.ok;
    }, 15000);
    ok('external Yandex exposes CDP endpoint', true);

    const s = await startServer({ YANDEX_CDP_ENDPOINT: `http://127.0.0.1:${cdpPort}` });
    cdpClient = s;
    const st = JSON.parse((await s.call('browser_status')).result);
    ok('cdp mode reported', st.mode === 'cdp', JSON.stringify(st));
    const nav = await s.call('browser_navigate', { url: base });
    ok('cdp navigate works', !nav.isError && nav.text.includes('Modes Test'), nav.text);
    const closeRes = await s.call('browser_close');
    ok('cdp browser_close disconnects', closeRes.text.includes('No open tabs'), closeRes.text);
    await sleep(300);
    const stillUp = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok);
    ok('cdp browser_close leaves external Yandex alive', stillUp);
    const nav2 = await s.call('browser_navigate', { url: base });
    ok('cdp reconnect works after close', !nav2.isError && nav2.text.includes('Modes Test'), nav2.text);
    await s.client.close();
    cdpClient = null;
    await sleep(300);
    const stillUp2 = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((r) => r.ok);
    ok('server exit leaves external Yandex alive', stillUp2);
  } finally {
    if (cdpClient) await cdpClient.client.close().catch(() => {});
    try {
      cdpChild.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(500);
  }

  /* ============================ C. headed force-close ============================ */
  if (process.env.YANDEX_TEST_HEADED === '1') {
    console.log('\n--- C. headed launch + force close ---');
    const s = await startServer({ YANDEX_HEADLESS: '0', YANDEX_CLOSE_TIMEOUT_MS: '1500' });
    const nav = await s.call('browser_navigate', { url: base });
    ok('headed navigate works', !nav.isError && nav.text.includes('Modes Test'), nav.text);
    const t0 = Date.now();
    const closeRes = await s.call('browser_close');
    const closeMs = Date.now() - t0;
    ok(`headed browser_close bounded (${closeMs}ms)`, !closeRes.isError && closeMs < 6000, closeRes.text);
    await waitFor(() => yandexMarkerPids().length === 0, 5000, 250, 'headed browser exits');
    ok('headed force-close leaves no orphan Yandex', true);
    await s.client.close();
  } else {
    console.log('\n(skipping headed test; set YANDEX_TEST_HEADED=1 to run)');
  }

  /* ============================ D. stdin EOF cleanup ============================ */
  console.log('\n--- D. stdin EOF cleanup ---');
  {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: projectRoot,
      env: {
        ...process.env,
        YANDEX_OUTPUT_DIR: outputDir,
        YANDEX_HEADLESS: '1',
        YANDEX_PREWARM: '1',
      },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    await waitFor(() => yandexMarkerPids().length >= 1, 6000, 150, 'prewarm starts browser'); // let prewarm launch the browser
    const before = yandexMarkerPids();
    ok('prewarm starts a Yandex process without any tool call', before.length >= 1, `pids=${before.join(',')}`);
    child.stdin.end();
    await waitFor(() => yandexMarkerPids().length === 0, 15000, 150, 'stdin EOF cleanup');
    ok('closing stdin shuts the server + browser down (no orphan)', true);
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }

  console.log(`\nAll ${passed} mode checks passed.`);
} catch (error) {
  console.error(`\nMode tests aborted: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  httpServer.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200);
}
