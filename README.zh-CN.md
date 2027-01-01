# Yandex Browser MCP

面向 **Yandex 浏览器** 的高性能 MCP 自动化服务，**纯 CDP 实现**（零 Playwright 依赖）：直接启动 Yandex（`--remote-debugging-port=0`），使用 Node 内置 WebSocket 走 Chrome DevTools Protocol，自行实现页面快照（带 `[ref=eN]`）、元素定位/操作、自动等待、下载/对话框/文件选择、PDF、Tracing 等全部能力。

- **35 个工具**：与 Playwright MCP 功能对齐（core + pdf + vision + testing + tracing），并增加 `browser_status`、`browser_cookies`、`browser_navigate_forward`。
- **零 Playwright**：不依赖 `playwright` / `playwright-core` / Chromium 浏览器缓存；只依赖 `@modelcontextprotocol/sdk` 和 `zod`。
- **运行要求**：Node.js **>= 22**（内置 WebSocket）；Yandex Browser（实测适配 `23.3.3.762` / Chromium 110）。
- **零构建**：纯 JavaScript（ESM），克隆即用，无需编译。
- **快**：预启动后首次导航 414ms（冷启动 2422ms），快照 19–25ms，点击全流程 373ms（含 250ms 稳定等待）。

---

## 1. 快速开始

### 安装

**方式 A — 从 GitHub 直接安装（无需发布到 npm registry）：**

```bash
# 全局安装（得到 bin 命令：yandex-browser-mcp）
npm install -g github:suzizhuo/yandexBrowser-mcp

# 或用 npx 直接运行（自动拉取缓存）
npx -y github:suzizhuo/yandexBrowser-mcp --help
```

**方式 B — 克隆仓库：**

```bash
git clone https://github.com/suzizhuo/yandexBrowser-mcp.git
cd yandexBrowser-mcp
npm install          # 仅 @modelcontextprotocol/sdk + zod
node src/index.js --help
```

### MCP 客户端配置（通用 mcpServers 格式，Claude Desktop / Cursor / Pi 等均适用）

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

已全局安装的话更简单（无需 npx 联网拉取）：

```json
{
  "mcpServers": {
    "yandex-browser": {
      "command": "yandex-browser-mcp"
    }
  }
}
```

> 提示：需要保留登录态时加 `--user-data-dir <目录>`（见 [三种运行模式](#5-三种运行模式)）；附着到已开启调试端口的 Yandex 用 `--cdp-endpoint http://127.0.0.1:9222`（`args` 中追加参数即可）。

### 命令行 / 测试（仓库开发）

```bash
npm test             # 单元 + 端到端 + 模式测试（真实启动 Yandex）
npm run test:smoke   # 83 项端到端检查
YANDEX_TEST_HEADED=1 npm run test:modes   # 额外验证有头模式
```

English documentation: [README.md](README.md)。

---

## 2. 纯 CDP 实现架构

| 环节 | Playwright MCP（Chrome）的做法 | 本项目（Yandex，纯 CDP） |
| --- | --- | --- |
| 启动浏览器 | `playwright-core` 用驱动协议启动 Chromium | `spawn(Yandex, ['--remote-debugging-port=0', '--user-data-dir=…', …])`；读取 `DevToolsActivePort` 得到端口 + WebSocket 路径，`--headless`（Yandex 23.3 的 `--headless=new` 关闭会挂起，旧 headless 才能干净退出） |
| 连接 | `connectOverCDP` 或内建驱动 | Node 内置 `WebSocket` 连接 browser 端点；`Target.setDiscoverTargets` + `Target.attachToTarget({flatten:true})`，所有页面命令带 `sessionId`（`src/cdp/connection.js`） |
| 页面快照 | `page._snapshotForAI()`（注入脚本生成 ARIA 树） | `Accessibility.getFullAXTree` → 自研转换器压缩/提升透明节点，输出 `- role "name" [props] [ref=eN]`；链接附 `- /url: …`；`ref` → `backendDOMNodeId`（`src/cdp/snapshot.js`） |
| 元素操作 | `aria-ref=eN` 选择器 + actionability 自动等待 | `ref` → `backendDOMNodeId` → `DOM.resolveNode` / `DOM.getBoxModel`；真实鼠标事件 `Input.dispatchMouseEvent`；点击前轮询可见/可用/滚动入视口 |
| 文本输入 | `fill` 走原生 setter + 事件；`pressSequentially` 逐字符按键 | `Runtime.callFunctionOn` 用原生 value setter + `input/change` 事件；慢速输入逐字符 `Input.dispatchKeyEvent` |
| 下拉/勾选 | `selectOption` / `setChecked` | JS 设置 `option.selected` + `input/change`；勾选调用元素 `click()` |
| 等待算法 | `waitForCompletion`：监听请求/主 frame 导航 + 模态 race | 相同算法重写（`src/utils.js`）：`Network.requestWillBeSent/responseReceived/loadingFailed` + `Page.frameNavigated` + 有界 `load` 等待 + 250ms settle |
| 模态处理 | dialog/filechooser 互斥，仅对应工具可用 | `Page.javascriptDialogOpening` / `Page.fileChooserOpened`（开启 `setInterceptFileChooserDialog`）→ 同样的互斥逻辑；`Page.handleJavaScriptDialog` / `DOM.setFileInputFiles` |
| 快照增量 | 树级 diff，`<changed>` 差异 | 相同快照直接返回空（跳过 Page state）；有变化返回完整快照（不做树 diff） |
| 响应格式 | Result / Ran code / Open tabs / console / downloads / modal / page state | 相同 Markdown 分区与结构 |
| 任意代码 | `vm` 注入 Playwright `page` | `vm` 注入自研的 Playwright 风格 `page` facade（`src/cdp/facade.js`）：`getByRole/getByText/getByLabel/getByPlaceholder/getByTestId/locator` + `click/fill/type/press/selectOption/check/uncheck/textContent/innerText/inputValue/getAttribute/isVisible/count/first/nth/last/waitFor/evaluate/screenshot`，`page.goto/title/url/content/evaluate/keyboard/mouse/…` |
| 截图/PDF | `page.screenshot` / `page.pdf` | `Page.captureScreenshot`（全页 clip + `captureBeyondViewport`） / `Page.printToPDF` |
| Cookies | `context.cookies()` 等 | `Storage.getCookies` / `setCookies` / `clearCookies` |
| Tracing | `context.tracing` zip | CDP `Tracing.start/end` + `Tracing.dataCollected` → 保存 Chrome trace JSON |
| 事件 | console/network/download | `Runtime.consoleAPICalled`、`Runtime.exceptionThrown`、`Log.entryAdded`、`Network.*`、`Browser.downloadWillBegin/Progress`、`Target.*` |
| 关闭 | `browser.close()` | 发送 `Browser.close` → 等主进程退出（默认 2s 预算）→ SIGTERM → SIGKILL；自建 profile 自动清理；CDP 附着模式只断开连接 |

**与 Playwright 引擎的能力差异（纯 CDP 的边界）**

- 快照只覆盖主 frame；iframe 内部元素不分配 ref（只保留 `- iframe` 节点）。
- 增量快照是"无变化省略 / 有变化全量"，不是 Playwright 的树级 `<changed>` diff。
- `browser_run_code` 的 `page` facade 是常用 API 子集（无路由拦截、frame 切换、storageState API 等；可用 `browser_evaluate` 直接写原始 JS 绕过）。
- Tracing 保存的是 Chrome trace JSON（不是 Playwright trace zip，可用 Chrome/Perfetto 打开）。
- Yandex 23.3 = Chromium 110，页面本身使用更新内核特性时不受支持。

**Yandex 专项适配**

- 启动参数：`--no-first-run --no-default-browser-check --disable-background-networking --disable-sync --disable-extensions --disable-popup-blocking --remote-allow-origins=*` 等，界面干净、启动快。
- 每个自建会话带唯一 `--yandex-mcp-instance=<id>` 标记（诊断/测试用）；关闭由自持的 child 进程句柄保证可靠，不依赖进程扫描。
- 有头/`--headless=new` 模式下 Yandex 收到 `Browser.close` 后可能长期不退出；关闭流程有超时预算（`--close-timeout-ms`，默认 2000ms）后强制结束，实测有头 `browser_close` 约 2.1s 返回。
- Profile 被占用（ProcessSingleton）错误转换为可操作提示。
- `browser_status` 返回模式、版本（`product: YaBrowser/…` / `HeadlessChrome/…`）、UA、标签页等。

---

## 3. 工具清单（35）

### Core（24）

| 工具 | 说明 |
| --- | --- |
| `browser_navigate` | 打开 URL（自动补全 `https://`，DCL + 有界 load 等待） |
| `browser_navigate_back` / `browser_navigate_forward` | 后退 / 前进（`Page.getNavigationHistory` + `navigateToHistoryEntry`） |
| `browser_click` | 按 `ref` 点击（双击、左/中/右键、修饰键） |
| `browser_type` | 填文本（`fill` / `slowly` 逐字符 / `submit` 回车） |
| `browser_fill_form` | 批量填表单：textbox / checkbox / radio / combobox / slider |
| `browser_select_option` | 下拉选择 |
| `browser_press_key` | 键盘按键（支持 `Control+A` 这类组合） |
| `browser_hover` / `browser_drag` | 悬停 / 拖拽 |
| `browser_handle_dialog` | 处理 alert/confirm/prompt |
| `browser_file_upload` | 处理文件选择器，上传文件 |
| `browser_evaluate` | 在页面或元素上执行 JS 函数 |
| `browser_run_code` | 运行 Playwright 风格代码（`page.getByRole(...).click()` / `return await page.title()`） |
| `browser_snapshot` | 获取完整可访问性快照（带 ref） |
| `browser_take_screenshot` | 视口 / 整页 / 元素截图（PNG/JPEG，返回图片 + 保存文件） |
| `browser_console_messages` | 控制台消息与页面异常（可按 error 过滤） |
| `browser_network_requests` | 当前页面加载后的网络请求与状态码 |
| `browser_wait_for` | 等待时间 / 文本出现 / 文本消失 |
| `browser_tabs` | 列出 / 新建（可带 URL）/ 关闭 / 切换标签页 |
| `browser_resize` | 调整视口（`Emulation.setDeviceMetricsOverride`） |
| `browser_close` | 关闭浏览器（下次调用自动重启） |
| `browser_status` ✨ | 模式、版本、UA、可执行文件、标签页、输出目录、配置 |
| `browser_cookies` ✨ | 读取 / 写入 / 清空 cookies（Storage 域） |

### PDF（1）

- `browser_pdf_save` — 页面另存为 PDF（headless）

### Vision（3）

- `browser_mouse_move_xy` / `browser_mouse_click_xy` / `browser_mouse_drag_xy` — 坐标级鼠标操作

### Testing（5）

- `browser_generate_locator` — 生成 `getByRole(...)` 或 CSS locator
- `browser_verify_element_visible` / `browser_verify_text_visible` / `browser_verify_list_visible` / `browser_verify_value` — 断言

### Tracing（2）

- `browser_start_tracing` / `browser_stop_tracing` — CDP trace，停止时保存 `traces/trace-<ts>.json`

可用 `--caps core,pdf,vision,testing,tracing` 裁剪（`core` 始终启用；默认全开）。

---

## 4. 配置

命令行参数与环境变量（`YANDEX_*`）等价，CLI 优先；也支持 `--config config.json`。

| 选项 | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--executable-path` | `YANDEX_PATH` / `YANDEX_EXECUTABLE_PATH` | 自动探测 | Yandex 可执行文件 |
| `--headed` / `--headless` | `YANDEX_HEADLESS=0/1` | headless | 是否有头 |
| `--user-data-dir <dir\|default>` | `YANDEX_USER_DATA_DIR` | 无（isolated） | 持久化 profile；`default` 指向真实 Yandex profile |
| `--profile-directory <name>` | `YANDEX_PROFILE_DIRECTORY` | — | profile 子目录（如 `Default`） |
| `--isolated` | `YANDEX_ISOLATED=1` | false | 强制隔离（忽略 user-data-dir） |
| `--cdp-endpoint <url>` | `YANDEX_CDP_ENDPOINT` | — | 附着到已开启调试端口的 Yandex |
| `--viewport <WxH>` | `YANDEX_VIEWPORT` | 1280x720 | 视口 |
| `--proxy-server` / `--proxy-bypass` | `YANDEX_PROXY_SERVER` / `YANDEX_PROXY_BYPASS` | — | 代理 |
| `--user-agent` | `YANDEX_USER_AGENT` | — | UA |
| `--ignore-https-errors` | `YANDEX_IGNORE_HTTPS_ERRORS` | false | 忽略证书错误 |
| `--no-sandbox` | `YANDEX_NO_SANDBOX` | false | 关闭沙箱 |
| `--block-service-workers` | `YANDEX_BLOCK_SERVICE_WORKERS` | false | 禁用 Service Worker |
| `--storage-state <path>` | `YANDEX_STORAGE_STATE` | — | 载入 cookies + localStorage |
| `--grant-permissions` | `YANDEX_GRANT_PERMISSIONS` | — | 授予权限（`Browser.grantPermissions`） |
| `--init-script <path>` | — | — | 注入初始化脚本（`Page.addScriptToEvaluateOnNewDocument`，可重复） |
| `--output-dir <dir>` | `YANDEX_OUTPUT_DIR` | `~/.yandex-browser-mcp/output` | 截图/PDF/下载/trace 输出目录 |
| `--caps <list>` | `YANDEX_CAPS` | 全部 | 工具能力集合 |
| `--prewarm` / `--no-prewarm` | `YANDEX_PREWARM=0/1` | true | 启动时预启动浏览器 |
| `--settle-ms <ms>` | `YANDEX_SETTLE_MS` | 250 | 动作后稳定等待 |
| `--request-wait-ms <ms>` | `YANDEX_REQUEST_WAIT_MS` | 10000 | 动作后等待在途请求的上限 |
| `--nav-load-wait-ms <ms>` | `YANDEX_NAV_LOAD_WAIT_MS` | 5000 | DCL 后等待 load 的上限 |
| `--close-timeout-ms <ms>` | `YANDEX_CLOSE_TIMEOUT_MS` | 2000 | 优雅关闭预算，超时后 SIGTERM/SIGKILL |
| `--timeout-action <ms>` | `YANDEX_TIMEOUT_ACTION` | 5000 | 单动作超时 |
| `--timeout-navigation <ms>` | `YANDEX_TIMEOUT_NAVIGATION` | 60000 | 导航超时 |
| `--image-responses <allow\|omit>` | `YANDEX_IMAGE_RESPONSES` | allow | 截图是否内联返回图片 |
| `--debug` | `YANDEX_MCP_DEBUG=1` | false | 仅向 stderr 输出调试日志（stdout 永远留给 MCP 协议） |

---

## 5. 三种运行模式

### A. 隔离模式（默认，最快）

每次服务生命周期使用临时 profile（`os.tmpdir()/yandex-mcp-profile-*`，关闭后清理），不触碰用户数据；`--headless` 启动约 1s。

### B. 持久化 profile（保留登录态）

```bash
node src/index.js --user-data-dir /path/to/profile
node src/index.js --user-data-dir default --profile-directory Default   # 真实 profile（先完全退出 Yandex）
```

真实 profile 位置：macOS `~/Library/Application Support/Yandex/YandexBrowser`，Windows `%LOCALAPPDATA%\Yandex\YandexBrowser\User Data`，Linux `~/.config/yandex-browser`。运行中的 Yandex 会锁住 profile（ProcessSingleton），此时请拷贝 profile 或用 CDP 附着。

### C. CDP 附着（使用用户真实会话）

```bash
# 1) 先退出 Yandex，再用调试端口启动（脚本默认 /tmp/yandex-cdp-profile）
./scripts/launch-yandex-cdp.sh 9222 &
# 2) MCP 附着
node src/index.js --cdp-endpoint http://127.0.0.1:9222
```

- 附着模式只连接 `/json/version` 返回的 browser WebSocket；`browser_close` / 服务退出只断开连接，**不会关闭外部 Yandex**（测试覆盖）。
- `--isolated` 在附着模式下会通过 `Target.createBrowserContext` 新建独立浏览器上下文。

---

## 6. 性能设计 & 实测

| 优化点 | 效果 |
| --- | --- |
| **预启动（prewarm）** | 连上即后台 `spawn Yandex + 连接 CDP`；首次 `browser_navigate` **2422ms → 414ms** |
| **无驱动层** | 直接 CDP 收发 JSON：无 Playwright 驱动协议与注入脚本初始化开销 |
| **快照快** | `Accessibility.getFullAXTree` + 本地转换：完整/增量 19–25ms；无变化时增量返回空，响应跳过 Page state |
| **稳定等待 250ms** | 点击 373ms、evaluate 271ms 全流程（可调 `--settle-ms`） |
| **有界等待** | 请求 10s / load 5s / 动作 5s / 关闭 2s，避免长轮询卡死 |
| **常驻浏览器** | 整个 MCP 进程复用同一浏览器，关闭最后标签页不杀浏览器 |
| **可靠关闭** | 自持 child 进程：`Browser.close` → 等退出 → SIGTERM → SIGKILL；headless 干净退出（旧 headless 模式），headed 约 2.1s 返回 |
| **干净退出** | 监听 stdin EOF / SIGINT / SIGTERM，客户端断开自动关闭浏览器，无孤儿进程（测试覆盖） |

实测（headless，`settleMs=250`）：

```
prewarm: navigate=414ms  snapshot=19ms  click=373ms  evaluate=271ms  screenshot=130ms
cold   : navigate=2422ms snapshot=25ms  click=380ms  evaluate=267ms  screenshot=169ms
```

---

## 7. 已知限制

1. **Node >= 22**：依赖内置 WebSocket；Node 18/20 会报明确错误。
2. **Yandex 内核**：23.3.3.762 = Chromium 110，不支持 110 之后的新 CSS/JS 特性。
3. **iframe**：快照/ref 只覆盖主 frame；iframe 内元素需用 `browser_evaluate` 处理。
4. **Profile 锁**：真实 profile 被运行中 Yandex 占用时报 `ProcessSingleton`；本工具返回可操作错误提示。
5. **headed 关闭**：Yandex 有头模式关闭可能拖延；超时后 SIGTERM/SIGKILL，`browser_close` 有界（约 2s + 预算）。
6. **PDF**：依赖 headless 模式。
7. **Tracing**：输出 Chrome trace JSON（非 Playwright zip）。
8. 不要同时多开同一 persistent profile；并发请用 isolated 或不同 profile。

---

## 8. 目录结构

```
yandexBrowser-mcp/
├── src/
│   ├── index.js            # MCP stdio 入口：注册工具、串行队列、预启动、退出清理
│   ├── config.js           # CLI/环境变量/JSON 配置解析 + 帮助文本
│   ├── yandex.js           # Yandex 可执行文件探测、启动错误翻译
│   ├── session.js          # 浏览器生命周期、标签页、下载、tracing、输出文件
│   ├── tab.js              # Tab：console/network/modal 跟踪、快照、ref 解析、等待
│   ├── response.js         # Markdown 响应渲染（Playwright MCP 风格分区）
│   ├── tools.js            # 35 个工具定义与执行逻辑
│   ├── utils.js            # Deferred、waitForCompletion、代码格式化等
│   └── cdp/
│       ├── connection.js   # Node 内置 WebSocket + CDP JSON-RPC（flatten session）
│       ├── browser.js      # 启动/附着 Yandex、目标发现、下载、cookies、tracing、关闭
│       ├── page.js         # 页面会话：导航、快照、交互、截图/PDF、模态
│       ├── snapshot.js     # AX 树 → 带 ref 的 YAML 快照
│       ├── query.js        # 页内 getByRole/getByText/... 查询助手 + CSS 选择器生成
│       ├── facade.js       # browser_run_code 的 Playwright 风格 page/context facade
│       └── keys.js         # 键盘键码表
├── scripts/
│   └── launch-yandex-cdp.sh
├── test/
│   ├── unit.mjs            # 28 项：配置解析、错误翻译、工具函数
│   ├── smoke.mjs           # 83 项：真实 Yandex 端到端全工具验证
│   └── modes.mjs           # 模式测试：持久化、CDP 附着、有头关闭、stdin EOF
├── package.json            # 依赖仅 @modelcontextprotocol/sdk + zod
└── README.md
```

---

## 9. 测试覆盖

- `test/unit.mjs`（28）：配置 CLI/ENV/默认值、`--caps`、`--help`、错误翻译、URL 规范化等。
- `test/smoke.mjs`（83）：工具发现、导航/快照/点击/输入/表单/键盘/任意代码（含 `return` 与异常传播）、console/network、截图（视口/整页/元素/JPEG）、dialog 模态互斥、文件上传、下载、等待、hover/drag、verify/locator、前进/后退、多标签页、resize、坐标鼠标、cookies、tracing、PDF、错误 ref、`browser_close` 后自动重启、`--caps core` 过滤。
- `test/modes.mjs`（15，含 headed 共 18）：persistent profile 持久化 localStorage、CDP 附着不关闭外部浏览器、headed 强制关闭、stdin EOF 无孤儿进程、prewarm 自动启动。
