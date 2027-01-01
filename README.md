# Yandex Browser MCP

[中文文档（完整版）](README.zh-CN.md)

A high-performance [Model Context Protocol](https://modelcontextprotocol.io) server for automating **Yandex Browser**, implemented directly on top of the raw Chrome DevTools Protocol — **zero Playwright dependency**.

It launches Yandex with `--remote-debugging-port=0`, connects over Node's built-in WebSocket, and implements everything itself: AI-friendly page snapshots with `[ref=eN]` handles, element location & interaction, auto-waiting, downloads, dialogs, file choosers, PDF, tracing, cookies, and network/console inspection.

## Highlights

- **35 tools** — aligned with Playwright MCP (core + pdf + vision + testing + tracing), plus `browser_status`, `browser_cookies`, and `browser_navigate_forward`.
- **No Playwright** — no driver protocol, no Chromium browser cache; only `@modelcontextprotocol/sdk` and `zod` as dependencies.
- **Fast** — prewarmed first navigation in ~414 ms (cold ~2.4 s), snapshots 19–25 ms, full click flow ~373 ms.
- **Zero build step** — plain ESM JavaScript; clone and run.
- **Runs anywhere Yandex runs** — macOS / Windows / Linux executable auto-detection.

## Requirements

- Node.js **>= 22** (built-in `WebSocket`)
- [Yandex Browser](https://browser.yandex.com/) installed (or any Chromium reachable via `--cdp-endpoint`)

## Install

**Option A — install straight from GitHub** (no npm registry release needed):

```bash
# global install (provides the `yandex-browser-mcp` bin)
npm install -g github:suzizhuo/yandexBrowser-mcp

# or run ad-hoc via npx
npx -y github:suzizhuo/yandexBrowser-mcp --help
```

**Option B — clone the repository:**

```bash
git clone https://github.com/suzizhuo/yandexBrowser-mcp.git
cd yandexBrowser-mcp
npm install          # only @modelcontextprotocol/sdk + zod
node src/index.js --help
```

## MCP client configuration

Works with any MCP client that supports `mcpServers` (Claude Desktop, Cursor, Cline, Pi, ...):

```json
{
  "mcpServers": {
    "yandex-browser": {
      "command": "npx",
      "args": ["-y", "github:suzizhuo/yandexBrowser-mcp"]
    }
  }
}
```

If globally installed, the simpler form also works:

```json
{
  "mcpServers": {
    "yandex-browser": {
      "command": "yandex-browser-mcp"
    }
  }
}
```

To keep logins, add `--user-data-dir <dir>` to `args` (see [run modes](README.zh-CN.md#5-三种运行模式) in the Chinese docs). To attach to an already-running Yandex, use `--cdp-endpoint http://127.0.0.1:9222` (start the browser with `--remote-debugging-port=9222`, or use [`scripts/launch-yandex-cdp.sh`](scripts/launch-yandex-cdp.sh)).

## Run modes

| Mode | Flag | Behavior |
| --- | --- | --- |
| **Isolated** (default) | — | Temp profile per server lifetime, auto-cleaned, touches nothing of yours |
| **Persistent profile** | `--user-data-dir <dir\|default>` | Keeps logins/session state; `default` targets the real Yandex profile (quit Yandex first — running instances lock the profile) |
| **CDP attach** | `--cdp-endpoint <url>` | Attach to an external Yandex debug port; `browser_close` only detaches, never kills the external browser |

## CLI options (subset)

```
--headed / --headless        window visibility (default: headless)
--user-data-dir <dir>        persistent profile ("default" = real Yandex profile)
--cdp-endpoint <url>         attach to a running Yandex debug port
--viewport <WxH>             e.g. 1280x720
--proxy-server <url>         e.g. http://127.0.0.1:7890
--caps <list>                tool capability set (default: all)
--no-prewarm                 disable browser prewarm on startup
--output-dir <dir>           screenshots/PDF/downloads/traces (default ~/.yandex-browser-mcp/output)
```

Full option/environment-variable table: [README.zh-CN.md § 4](README.zh-CN.md#4-配置).

## Development & tests

```bash
npm test             # unit + end-to-end + mode tests (launches real Yandex)
npm run test:unit    # config/parsing tests only, no browser needed
npm run test:smoke   # 83 end-to-end checks
YANDEX_TEST_HEADED=1 npm run test:modes   # extra headed-mode verification
```

## Architecture (summary)

Pure CDP pipeline: `spawn(Yandex)` → read `DevToolsActivePort` → built-in `WebSocket` browser endpoint → `Target.setDiscoverTargets` + flattened sessions → accessibility-tree snapshots (`Accessibility.getFullAXTree`) converted to a compact YAML-ish format with stable `ref=eN` handles → real input via `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`. A Playwright-style `page` facade is provided inside `browser_run_code`. Detailed table: [README.zh-CN.md § 2](README.zh-CN.md#2-纯-cdp-实现架构).

## Known limitations

- Snapshots cover the main frame only; elements inside iframes have no `ref` (use `browser_evaluate`).
- Incremental snapshots return "empty when unchanged / full when changed", not Playwright's tree diff.
- Yandex 23.3 = Chromium 110; pages using newer engine features are unsupported.
- PDF requires headless mode; tracing outputs Chrome trace JSON (not a Playwright zip).

## License

[MIT](LICENSE)
