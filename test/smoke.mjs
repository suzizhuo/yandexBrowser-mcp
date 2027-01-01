#!/usr/bin/env node
/**
 * End-to-end smoke test: spawns the MCP server over stdio, drives the real
 * Yandex Browser against a local test HTTP server and verifies every tool.
 *
 * Run with: npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(projectRoot, 'src', 'index.js');
const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yandex-mcp-test-'));
const uploadFile = path.join(outputDir, 'upload.txt');
fs.writeFileSync(uploadFile, 'upload-payload');

const page2Html = `<!doctype html><html><head><title>Page Two</title></head>
<body><h1>Page Two</h1><a href="/">Home</a></body></html>`;

const indexHtml = `<!doctype html>
<html><head><title>Yandex MCP Test</title></head>
<body>
  <h1>Hello Yandex</h1>
  <button id="btn" onclick="document.getElementById('out').textContent='clicked'">Click me</button>
  <div id="out">initial</div>
  <label>Your name <input id="name" placeholder="Your name"></label>
  <label><input type="checkbox" id="agree"> Agree</label>
  <select id="sel" aria-label="Fruit"><option value="a">Apple</option><option value="b">Banana</option></select>
  <button id="alert" onclick="alert('hi from dialog')">Alert me</button>
  <input type="file" id="file" aria-label="Upload file">
  <a id="dl" href="/download" download="sample.txt">Download</a>
  <div role="list" aria-label="Items"><div role="listitem">Alpha</div><div role="listitem">Beta</div></div>
  <a href="/page2">Go page 2</a>
  <script>
    console.log('startup-console');
    fetch('/api').then(r => r.json()).then(j => console.log('api-ok', j.ok));
  </script>
</body></html>`;

const httpServer = http.createServer((req, res) => {
  if (req.url === '/api') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/download') {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-disposition': 'attachment; filename="sample.txt"',
    });
    res.end('downloaded-content');
    return;
  }
  if (req.url === '/page2') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page2Html);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(indexHtml);
});
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${httpServer.address().port}`;

let passed = 0;
function ok(label, cond, detail = '') {
  if (!cond) {
    console.error(`\n✗ FAILED: ${label}${detail ? '\n' + String(detail).slice(0, 4000) : ''}`);
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`✓ ${label}`);
}

function section(text, name) {
  const marker = `### ${name}\n`;
  const i = text.indexOf(marker);
  if (i === -1) return '';
  const rest = text.slice(i + marker.length);
  const next = rest.search(/\n### /);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

function refFor(text, needle) {
  const line = text
    .split('\n')
    .find((l) => l.includes('[ref=') && l.includes(needle));
  if (!line) throw new Error(`Could not find ref for "${needle}" in response:\n${text}`);
  const m = line.match(/\[ref=(e\d+)\]/);
  if (!m) throw new Error(`No ref in line: ${line}`);
  return m[1];
}

function startClient(extraEnv = {}, args = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry, ...args],
    cwd: projectRoot,
    env: {
      ...process.env,
      YANDEX_OUTPUT_DIR: outputDir,
      YANDEX_SETTLE_MS: '150',
      YANDEX_HEADLESS: '1',
      YANDEX_PREWARM: '1',
      ...extraEnv,
    },
    stderr: process.env.YANDEX_TEST_VERBOSE ? 'inherit' : 'ignore',
  });
  const client = new Client({ name: 'yandex-mcp-smoke-test', version: '1.0.0' });
  return { client, transport };
}

const { client, transport } = startClient();

async function call(name, args = {}) {
  const raw = await client.callTool({ name, arguments: args });
  const text = raw.content
    .filter((c) => c.type === 'text')
    .map((c) => c.text || '')
    .join('\n');
  return { text, isError: Boolean(raw.isError), content: raw.content, result: section(text, 'Result') };
}

try {
  await client.connect(transport);

  /* ----------------------------- discovery ----------------------------- */
  const { tools } = await client.listTools();
  const names = new Set(tools.map((t) => t.name));
  ok('exposes 35 tools', tools.length === 35, `got ${tools.length}: ${[...names].join(', ')}`);
  for (const expected of [
    'browser_navigate',
    'browser_click',
    'browser_type',
    'browser_fill_form',
    'browser_snapshot',
    'browser_take_screenshot',
    'browser_run_code',
    'browser_tabs',
    'browser_pdf_save',
    'browser_cookies',
    'browser_status',
    'browser_verify_element_visible',
    'browser_start_tracing',
    'browser_stop_tracing',
    'browser_mouse_click_xy',
  ]) {
    ok(`tool registered: ${expected}`, names.has(expected));
  }

  /* ----------------------------- status ----------------------------- */
  const status0 = JSON.parse((await call('browser_status')).result);
  ok('status: isolated mode', status0.mode === 'isolated', JSON.stringify(status0));
  ok('status: finds Yandex executable', /Yandex/.test(status0.executablePath || ''), status0.executablePath);

  /* ----------------------------- navigate + snapshot ----------------------------- */
  let nav = await call('browser_navigate', { url: base });
  ok('navigate succeeds', !nav.isError, nav.text);
  ok('navigate returns URL + title', nav.text.includes(`Page URL: ${base}`) && nav.text.includes('Page Title: Yandex MCP Test'), nav.text);
  ok('snapshot contains page content', nav.text.includes('Hello Yandex'), nav.text);

  // Re-snapshot (full)
  nav = await call('browser_snapshot');
  ok('browser_snapshot returns full snapshot', nav.text.includes('Hello Yandex') && nav.text.includes('ref='), nav.text);

  /* ----------------------------- click ----------------------------- */
  const clickRef = refFor(nav.text, 'button "Click me"');
  const clickRes = await call('browser_click', { element: 'Click me button', ref: clickRef });
  ok('click runs without error', !clickRes.isError, clickRes.text);
  let evalRes = await call('browser_evaluate', { function: "() => document.querySelector('#out').textContent" });
  ok('click changed DOM', evalRes.result === '"clicked"', evalRes.text);

  /* ----------------------------- type + verify_value ----------------------------- */
  nav = await call('browser_snapshot');
  const nameRef = refFor(nav.text, 'Your name');
  const typeRes = await call('browser_type', { element: 'Name input', ref: nameRef, text: 'Alice' });
  ok('type runs without error', !typeRes.isError, typeRes.text);
  evalRes = await call('browser_evaluate', { function: "() => document.querySelector('#name').value" });
  ok('type filled the input', evalRes.result === '"Alice"', evalRes.text);

  // submit-less slow typing
  const slowRes = await call('browser_type', { element: 'Name input', ref: nameRef, text: 'X', slowly: true });
  ok('slow type (pressSequentially) works', !slowRes.isError, slowRes.text);
  const verifyVal = await call('browser_verify_value', {
    type: 'textbox',
    element: 'Name input',
    ref: nameRef,
    value: 'AliceX',
  });
  ok('verify_value on textbox', !verifyVal.isError && verifyVal.result === 'Done', verifyVal.text);

  /* ----------------------------- fill_form ----------------------------- */
  nav = await call('browser_snapshot');
  const agreeRef = refFor(nav.text, 'checkbox "Agree"');
  const fruitRef = refFor(nav.text, 'combobox "Fruit"');
  const fillRes = await call('browser_fill_form', {
    fields: [
      { name: 'Agree', type: 'checkbox', ref: agreeRef, value: 'true' },
      { name: 'Fruit', type: 'combobox', ref: fruitRef, value: 'Banana' },
    ],
  });
  ok('fill_form works', !fillRes.isError, fillRes.text);
  evalRes = await call('browser_evaluate', {
    function: "() => [document.querySelector('#agree').checked, document.querySelector('#sel').value].join(',')",
  });
  ok('fill_form set checkbox + combobox', evalRes.result === '"true,b"', evalRes.text);

  /* ----------------------------- press_key ----------------------------- */
  const keyRes = await call('browser_press_key', { key: 'Tab' });
  ok('press_key works', !keyRes.isError, keyRes.text);

  /* ----------------------------- run_code ----------------------------- */
  const runRes = await call('browser_run_code', { code: "await page.locator('#name').fill('Bob');" });
  ok('run_code works', !runRes.isError, runRes.text);
  evalRes = await call('browser_evaluate', { function: "() => document.querySelector('#name').value" });
  ok('run_code mutated page', evalRes.result === '"Bob"', evalRes.text);
  const runReturn = await call('browser_run_code', { code: 'return await page.title();' });
  ok('run_code supports return statements', !runReturn.isError, runReturn.text);
  const runThrow = await call('browser_run_code', { code: "throw new Error('boom-from-code');" });
  ok('run_code propagates thrown errors', runThrow.isError && runThrow.text.includes('boom-from-code'), runThrow.text);

  /* ----------------------------- console + network ----------------------------- */
  const consoleRes = await call('browser_console_messages');
  ok('console_messages includes page log', consoleRes.text.includes('startup-console'), consoleRes.text);
  const netRes = await call('browser_network_requests');
  ok('network_requests includes /api', netRes.text.includes('/api') && netRes.text.includes('[GET]'), netRes.text);

  /* ----------------------------- screenshot ----------------------------- */
  const shotRes = await call('browser_take_screenshot', { filename: 'shot.png', fullPage: true });
  const shotPath = path.join(outputDir, 'shot.png');
  ok('screenshot saved to output dir', fs.existsSync(shotPath) && fs.statSync(shotPath).size > 1000, shotRes.text);
  ok('screenshot returns image content', shotRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));
  const elShot = await call('browser_take_screenshot', { filename: 'btn.png', element: 'Click me button', ref: clickRef });
  ok('element screenshot works', !elShot.isError && fs.existsSync(path.join(outputDir, 'btn.png')), elShot.text);
  const jpegShot = await call('browser_take_screenshot', { filename: 'shot.jpeg', type: 'jpeg' });
  ok('jpeg screenshot works', fs.existsSync(path.join(outputDir, 'shot.jpeg')), jpegShot.text);

  /* ----------------------------- dialog modal state ----------------------------- */
  nav = await call('browser_snapshot');
  const alertRef = refFor(nav.text, 'button "Alert me"');
  const alertClick = await call('browser_click', { element: 'Alert me button', ref: alertRef });
  ok('dialog click returns modal state', alertClick.text.includes('### Modal state') && alertClick.text.includes('browser_handle_dialog'), alertClick.text);
  const blocked = await call('browser_evaluate', { function: '() => 1' });
  ok('other tools blocked while modal open', blocked.isError && blocked.text.includes('does not handle the modal state'), blocked.text);
  const handleDlg = await call('browser_handle_dialog', { accept: true });
  ok('handle_dialog accepts + snapshot returns', !handleDlg.isError && handleDlg.text.includes('Hello Yandex'), handleDlg.text);
  evalRes = await call('browser_evaluate', { function: '() => 1 + 1' });
  ok('JS works after dialog', evalRes.result === '2', evalRes.text);

  /* ----------------------------- file upload ----------------------------- */
  const fcRes = await call('browser_run_code', { code: "await page.locator('#file').click();" });
  ok('file input click returns modal state', fcRes.text.includes('### Modal state') && fcRes.text.includes('browser_file_upload'), fcRes.text);
  const uploadRes = await call('browser_file_upload', { paths: [uploadFile] });
  ok('file_upload works', !uploadRes.isError, uploadRes.text);
  evalRes = await call('browser_evaluate', { function: "() => document.querySelector('#file').files.length" });
  ok('file uploaded (files.length === 1)', evalRes.result === '1', evalRes.text);

  /* ----------------------------- download ----------------------------- */
  const dlRes = await call('browser_run_code', { code: "await page.locator('#dl').click();" });
  await new Promise((r) => setTimeout(r, 600));
  let dlText = dlRes.text;
  const dlPath = path.join(outputDir, 'sample.txt');
  if (!fs.existsSync(dlPath) || !fs.readFileSync(dlPath, 'utf8').includes('downloaded-content')) {
    const snapAfterDl = await call('browser_snapshot');
    dlText += '\n' + snapAfterDl.text;
  }
  ok('download saved to output dir', fs.existsSync(dlPath) && fs.readFileSync(dlPath, 'utf8') === 'downloaded-content', dlText);
  ok('download reported in response', dlText.includes('Downloads') && dlText.includes('sample.txt'), dlText);

  /* ----------------------------- wait_for ----------------------------- */
  const waitTime = await call('browser_wait_for', { time: 0.1 });
  ok('wait_for time', !waitTime.isError && waitTime.result.includes('Waited for'), waitTime.text);
  const waitText = await call('browser_wait_for', { text: 'Hello Yandex' });
  ok('wait_for text visible', !waitText.isError, waitText.text);

  /* ----------------------------- hover + drag ----------------------------- */
  nav = await call('browser_snapshot');
  const linkRef = refFor(nav.text, 'link "Go page 2"');
  const hoverRes = await call('browser_hover', { element: 'Go page 2 link', ref: linkRef });
  ok('hover works', !hoverRes.isError, hoverRes.text);
  const listRef = refFor(nav.text, 'list "Items"');
  const dragRes = await call('browser_drag', {
    startElement: 'list',
    startRef: listRef,
    endElement: 'heading',
    endRef: refFor(nav.text, 'heading "Hello Yandex"'),
  });
  ok('drag works', !dragRes.isError, dragRes.text);

  /* ----------------------------- verify tools ----------------------------- */
  const vis = await call('browser_verify_element_visible', { role: 'heading', accessibleName: 'Hello Yandex' });
  ok('verify_element_visible', !vis.isError && vis.result === 'Done', vis.text);
  const txt = await call('browser_verify_text_visible', { text: 'Hello Yandex' });
  ok('verify_text_visible', !txt.isError && txt.result === 'Done', txt.text);
  const listVerify = await call('browser_verify_list_visible', {
    element: 'Items list',
    ref: listRef,
    items: ['Alpha', 'Beta'],
  });
  ok('verify_list_visible', !listVerify.isError && listVerify.result === 'Done', listVerify.text);
  const locatorRes = await call('browser_generate_locator', { element: 'Go page 2 link', ref: linkRef });
  ok('generate_locator returns a locator', /getByRole\(|locator\(/.test(locatorRes.result), locatorRes.text);

  /* ----------------------------- back / forward ----------------------------- */
  await call('browser_navigate', { url: `${base}/page2` });
  const backRes = await call('browser_navigate_back');
  ok('navigate_back returns to first page', backRes.text.includes('Page Title: Yandex MCP Test'), backRes.text);
  const fwdRes = await call('browser_navigate_forward');
  ok('navigate_forward goes to page 2', fwdRes.text.includes('Page Title: Page Two'), fwdRes.text);
  await call('browser_navigate', { url: base });

  /* ----------------------------- tabs ----------------------------- */
  const newTabRes = await call('browser_tabs', { action: 'new', url: `${base}/page2` });
  ok('tabs new opens url + lists tabs', newTabRes.text.includes('### Open tabs') && newTabRes.text.includes('Page Two'), newTabRes.text);
  const listTabs = await call('browser_tabs', { action: 'list' });
  ok('tabs list shows 2 tabs', (listTabs.text.match(/^- \d+:/gm) || []).length === 2, listTabs.text);
  const selectTab = await call('browser_tabs', { action: 'select', index: 0 });
  ok('tabs select switches current tab', selectTab.text.includes('Page Title: Yandex MCP Test') && selectTab.text.includes('(current)'), selectTab.text);
  const closeTab = await call('browser_tabs', { action: 'close', index: 1 });
  ok('tabs close works', !closeTab.isError, closeTab.text);
  const statusTabs = JSON.parse((await call('browser_status')).result);
  ok('one tab left after close', statusTabs.tabs.length === 1, JSON.stringify(statusTabs.tabs));

  /* ----------------------------- resize ----------------------------- */
  const resizeRes = await call('browser_resize', { width: 900, height: 640 });
  ok('resize works', !resizeRes.isError, resizeRes.text);
  evalRes = await call('browser_evaluate', { function: '() => `${innerWidth}x${innerHeight}`' });
  ok('resize changed viewport', evalRes.result === '"900x640"', evalRes.text);

  /* ----------------------------- mouse xy ----------------------------- */
  await call('browser_evaluate', { function: "() => { document.querySelector('#out').textContent='initial'; }" });
  const boxRes = await call('browser_evaluate', {
    function: "() => { const r = document.querySelector('#btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }",
  });
  const box = JSON.parse(boxRes.result);
  const moveRes = await call('browser_mouse_move_xy', { x: box.x, y: box.y });
  ok('mouse_move_xy works', !moveRes.isError, moveRes.text);
  const xyClick = await call('browser_mouse_click_xy', { x: box.x, y: box.y });
  ok('mouse_click_xy works', !xyClick.isError, xyClick.text);
  evalRes = await call('browser_evaluate', { function: "() => document.querySelector('#out').textContent" });
  ok('mouse_click_xy clicked the button', evalRes.result === '"clicked"', evalRes.text);
  const xyDrag = await call('browser_mouse_drag_xy', { startX: box.x, startY: box.y, endX: box.x + 30, endY: box.y + 20 });
  ok('mouse_drag_xy works', !xyDrag.isError, xyDrag.text);

  /* ----------------------------- cookies ----------------------------- */
  const setCookie = await call('browser_cookies', {
    action: 'set',
    cookies: [{ name: 'ytest', value: '123', url: base }],
  });
  ok('cookies set', !setCookie.isError && setCookie.result.includes('Added 1'), setCookie.text);
  const getCookie = await call('browser_cookies', { action: 'get', urls: [base] });
  ok('cookies get returns cookie', getCookie.result.includes('ytest') && getCookie.result.includes('123'), getCookie.text);
  const clearCookie = await call('browser_cookies', { action: 'clear' });
  ok('cookies clear', clearCookie.result.includes('Cleared'), clearCookie.text);

  /* ----------------------------- tracing ----------------------------- */
  const startTrace = await call('browser_start_tracing');
  ok('start_tracing works', !startTrace.isError && startTrace.result.includes('Tracing started'), startTrace.text);
  await call('browser_evaluate', { function: '() => document.title' });
  const stopTrace = await call('browser_stop_tracing');
  const traceMatch = stopTrace.result.match(/saved to (.+\.(?:zip|json))/i);
  let traceOk = false;
  if (traceMatch && fs.existsSync(traceMatch[1])) {
    const rawTrace = fs.readFileSync(traceMatch[1], 'utf8');
    traceOk = traceMatch[1].endsWith('.json')
      ? (() => { try { return JSON.parse(rawTrace).traceEvents.length > 0; } catch { return false; } })()
      : rawTrace.length > 500;
  }
  ok('stop_tracing saves trace file', !stopTrace.isError && traceOk, stopTrace.text);

  /* ----------------------------- pdf ----------------------------- */
  const pdfRes = await call('browser_pdf_save', { filename: 'page.pdf' });
  const pdfPath = path.join(outputDir, 'page.pdf');
  ok('pdf_save works', !pdfRes.isError && fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 1000 && fs.readFileSync(pdfPath).subarray(0, 4).toString() === '%PDF', pdfRes.text);

  /* ----------------------------- error handling ----------------------------- */
  const badRef = await call('browser_click', { element: 'missing', ref: 'e99999' });
  ok('bad ref returns error status', badRef.isError, badRef.text);

  /* ----------------------------- close + relaunch ----------------------------- */
  const closeRes = await call('browser_close');
  ok('browser_close reports no open tabs', closeRes.text.includes('No open tabs'), closeRes.text);
  const statusClosed = JSON.parse((await call('browser_status')).result);
  ok('status disconnected after close', statusClosed.connected === false, JSON.stringify(statusClosed));
  const reopen = await call('browser_navigate', { url: `${base}/page2` });
  ok('next call auto-relaunches browser', !reopen.isError && reopen.text.includes('Page Title: Page Two'), reopen.text);
  const statusRe = JSON.parse((await call('browser_status')).result);
  ok('status connected after relaunch', statusRe.connected === true, JSON.stringify(statusRe));

  /* ----------------------------- caps filter ----------------------------- */
  const core = startClient({}, ['--caps', 'core']);
  await core.client.connect(core.transport);
  const coreTools = await core.client.listTools();
  ok('--caps core exposes only core tools', coreTools.tools.length === 24 && !coreTools.tools.some((t) => t.name === 'browser_pdf_save'), `got ${coreTools.tools.length}`);
  await core.client.close();

  await client.close();
  console.log(`\nAll ${passed} checks passed. Output dir: ${outputDir}`);
} catch (error) {
  console.error(`\nTest aborted: ${error?.message || error}`);
  try {
    await client.close();
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  httpServer.close();
  await new Promise((r) => setTimeout(r, 300));
  // Verify no test-owned Yandex process survives.
  try {
    const ps = execFileSync('ps', ['axww', '-o', 'pid=,command='], { encoding: 'utf8' });
    const leftovers = ps
      .split('\n')
      .filter((line) => line.includes('--yandex-mcp-instance='))
      .filter((line) => {
        // Match only real Yandex main processes: the command's argv[0] ends
        // with the Yandex binary (shells wrapping the marker show up with
        // extra text after the binary path).
        const markerIdx = line.indexOf('--yandex-mcp-instance=');
        const before = line.slice(0, markerIdx).trim();
        return /\/Contents\/MacOS\/Yandex$/.test(before) || /(^|[\s"])Yandex$/.test(before);
      });
    if (leftovers.length && execFileSync) {
      console.error(`Warning: ${leftovers.length} leftover Yandex test process(es):\n${leftovers.join('\n')}`);
    } else {
      console.log('No leftover Yandex test processes.');
    }
  } catch {
    /* ps may be unavailable on Windows */
  }
  // Give the event loop a moment to flush before exiting on failure.
  setTimeout(() => process.exit(process.exitCode || 0), 200);
}

// Extra safety net for the test harness itself: if this smoke run ends while
// a marker-carrying Yandex is still alive (e.g. an aborted run), kill it so
// repeated runs don't accumulate orphans. Production shutdown paths are
// covered by test/modes.mjs.
setTimeout(() => {
  try {
    const ps = execFileSync('ps', ['axww', '-o', 'pid=,command='], { encoding: 'utf8' });
    for (const line of ps.split('\n')) {
      if (line.includes('--yandex-mcp-instance=') && /\/Contents\/MacOS\/Yandex(?: |$)/.test(line)) {
        try {
          process.kill(Number(line.trim().split(/\s+/)[0]), 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}, 500).unref();
