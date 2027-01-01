#!/usr/bin/env node
/**
 * yandex-browser-mcp — MCP server for automating Yandex Browser.
 *
 * Pure CDP implementation (no Playwright dependency): Yandex Browser is
 * spawned with --remote-debugging-port=0 and driven over the raw Chrome
 * DevTools Protocol using Node's built-in WebSocket. Page snapshots come from
 * Accessibility.getFullAXTree() and element refs map to backendDOMNodeIds.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { VERSION, loadConfig, usage } from './config.js';
import { Session } from './session.js';
import { Response } from './response.js';
import { executeTool, toolsForCaps } from './tools.js';

async function main() {
  let loaded;
  try {
    loaded = loadConfig(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`yandex-browser-mcp: ${error?.message || error}\n\n${usage()}`);
    process.exit(1);
  }
  const { config, help, version } = loaded;
  if (help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (version) {
    process.stdout.write(VERSION + '\n');
    process.exit(0);
  }

  const session = new Session(config);
  const server = new McpServer({ name: 'yandex-browser-mcp', version: VERSION });

  // MCP clients may send concurrent requests; serialize tool calls because a
  // browser session is stateful (current tab, modal state, tracing, ...).
  let queue = Promise.resolve();
  const enqueue = (task) => {
    const run = queue.then(task, task);
    queue = run.then(
      () => {},
      () => {}
    );
    return run;
  };

  for (const tool of toolsForCaps(config.caps)) {
    const annotations = {
      title: tool.title,
      readOnlyHint: tool.type === 'readOnly' || tool.type === 'assertion',
      destructiveHint: tool.type === 'action' || tool.type === 'input',
      openWorldHint: true,
    };
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema || {},
        annotations,
      },
      async (args) =>
        await enqueue(async () => {
          const response = new Response(session, tool.name, args || {});
          try {
            await executeTool(session, tool, args || {}, response);
            await response.finish();
          } catch (error) {
            if (config.debug) console.error(`[yandex-mcp] ${tool.name} failed:`, error?.stack || error);
            response.addError(error?.message || String(error));
          }
          return response.serialize();
        })
    );
  }

  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Never hang forever on exit, even if the browser is stuck shutting down.
    // Give the browser the full close budget, then hard-exit; the child handle
    // kill chain inside Session.dispose is the real cleanup guarantee.
    const hardExit = setTimeout(() => process.exit(code), Math.max(6000, config.closeTimeoutMs + 5000));
    hardExit.unref();
    try {
      await session.dispose();
    } catch (error) {
      if (config.debug) console.error('[yandex-mcp] shutdown error:', error?.stack || error);
    }
    clearTimeout(hardExit);
    process.exit(code);
  };

  transport.onclose = () => {
    void shutdown(0);
  };
  // StdioServerTransport only calls onclose() when close() is invoked; it does
  // not watch stdin EOF. Handle it ourselves so a dead client never leaves an
  // orphan Yandex browser process behind.
  process.stdin.on('end', () => void shutdown(0));
  process.stdin.on('close', () => void shutdown(0));
  process.stdin.on('error', () => void shutdown(0));
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));
  process.on('unhandledRejection', (reason) => {
    if (config.debug) console.error('[yandex-mcp] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (error) => {
    if (config.debug) console.error('[yandex-mcp] uncaughtException:', error?.stack || error);
  });

  if (config.debug) {
    console.error('[yandex-mcp] starting', {
      version: VERSION,
      mode: session.mode(),
      headless: config.headless,
      caps: config.caps,
      outputDir: config.outputDir,
    });
  }

  await server.connect(transport);

  // Warm the browser while the MCP handshake finishes so the first tool call
  // does not pay the ~1s launch cost.
  session.prewarm();
}

main().catch((error) => {
  process.stderr.write(`yandex-browser-mcp fatal: ${error?.stack || error}\n`);
  process.exit(1);
});
