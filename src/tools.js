import fs from 'node:fs';
import vm from 'node:vm';
import { z } from 'zod';
import {
  dateAsFileName,
  escapeWithQuotes,
  formatObject,
  normalizeUrl,
  quote,
  sleep,
} from './utils.js';
import { createContextFacade, createPageFacade } from './cdp/facade.js';

/* -------------------------------------------------------------------------- */
/*                                  schemas                                   */
/* -------------------------------------------------------------------------- */

const elementSchema = {
  element: z
    .string()
    .describe('Human-readable element description used to obtain permission to interact with the element'),
  ref: z.string().describe('Exact target element reference from the page snapshot'),
};

const clickSchema = {
  ...elementSchema,
  doubleClick: z.boolean().optional().describe('Whether to perform a double click instead of a single click'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('Button to click, defaults to left'),
  modifiers: z
    .array(z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift']))
    .optional()
    .describe('Modifier keys to press'),
};

const typeSchema = {
  ...elementSchema,
  text: z.string().describe('Text to type into the element'),
  submit: z.boolean().optional().describe('Whether to submit entered text (press Enter after)'),
  slowly: z
    .boolean()
    .optional()
    .describe(
      'Whether to type one character at a time. Useful for triggering key handlers in the page. By default entire text is filled in at once.'
    ),
};

const cookieSchema = z.object({
  name: z.string().describe('Cookie name'),
  value: z.string().describe('Cookie value'),
  url: z.string().optional().describe('Cookie URL (alternative to domain/path)'),
  domain: z.string().optional().describe('Cookie domain'),
  path: z.string().optional().describe('Cookie path'),
  expires: z.number().optional().describe('Expiry as Unix time in seconds'),
  httpOnly: z.boolean().optional(),
  secure: z.boolean().optional(),
  sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
});

/* -------------------------------------------------------------------------- */
/*                                 definitions                                */
/* -------------------------------------------------------------------------- */

const tools = [];

function formatCodeOptions(options) {
  const clean = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
  const formatted = formatObject(clean, ' ', 'oneline');
  return formatted === '{}' ? '' : formatted;
}

/* --------------------------------- core ---------------------------------- */

tools.push({
  name: 'browser_navigate',
  title: 'Navigate to a URL',
  description: 'Navigate to a URL',
  capability: 'core',
  type: 'action',
  inputSchema: {
    url: z.string().describe('The URL to navigate to'),
  },
  run: async (session, params, response) => {
    const tab = await session.ensureTab();
    const url = normalizeUrl(params.url);
    await tab.navigate(url);
    response.setIncludeSnapshot();
    response.addCode(`await page.goto(${quote(url)});`);
  },
});

tools.push({
  name: 'browser_navigate_back',
  title: 'Go back',
  description: 'Go back to the previous page',
  capability: 'core',
  type: 'action',
  inputSchema: {},
  tabRun: async (tab, params, response) => {
    await tab.page.goBack().catch(() => null);
    await tab.waitForLoadState('load', { timeout: tab.session.config.navLoadWaitMs });
    response.setIncludeSnapshot();
    response.addCode('await page.goBack();');
  },
});

tools.push({
  name: 'browser_navigate_forward',
  title: 'Go forward',
  description: 'Go forward to the next page in history',
  capability: 'core',
  type: 'action',
  inputSchema: {},
  tabRun: async (tab, params, response) => {
    await tab.page.goForward().catch(() => null);
    await tab.waitForLoadState('load', { timeout: tab.session.config.navLoadWaitMs });
    response.setIncludeSnapshot();
    response.addCode('await page.goForward();');
  },
});

tools.push({
  name: 'browser_click',
  title: 'Click',
  description: 'Perform click on a web page',
  capability: 'core',
  type: 'input',
  inputSchema: clickSchema,
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    const { locator, resolved } = await tab.refLocator(params);
    const options = {};
    if (params.button) options.button = params.button;
    if (params.modifiers) options.modifiers = params.modifiers;
    const formatted = formatCodeOptions(options);
    if (params.doubleClick) response.addCode(`await page.${resolved}.dblclick(${formatted});`);
    else response.addCode(`await page.${resolved}.click(${formatted});`);
    await tab.waitForCompletion(async () => {
      if (params.doubleClick) await locator.dblclick(options);
      else await locator.click(options);
    });
  },
});

tools.push({
  name: 'browser_type',
  title: 'Type text',
  description: 'Type text into editable element',
  capability: 'core',
  type: 'input',
  inputSchema: typeSchema,
  tabRun: async (tab, params, response) => {
    const { locator, resolved } = await tab.refLocator(params);
    await tab.waitForCompletion(async () => {
      if (params.slowly) {
        response.setIncludeSnapshot();
        response.addCode(`await page.${resolved}.pressSequentially(${quote(params.text)});`);
        await locator.pressSequentially(params.text);
      } else {
        response.addCode(`await page.${resolved}.fill(${quote(params.text)});`);
        await locator.fill(params.text);
      }
      if (params.submit) {
        response.setIncludeSnapshot();
        response.addCode(`await page.${resolved}.press('Enter');`);
        await locator.press('Enter');
      }
    });
  },
});

tools.push({
  name: 'browser_fill_form',
  title: 'Fill form',
  description: 'Fill multiple form fields',
  capability: 'core',
  type: 'input',
  inputSchema: {
    fields: z
      .array(
        z.object({
          name: z.string().describe('Human-readable field name'),
          type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']).describe('Type of the field'),
          ref: z.string().describe('Exact target field reference from the page snapshot'),
          value: z
            .string()
            .describe(
              'Value to fill in the field. If the field is a checkbox, the value should be `true` or `false`. If the field is a combobox, the value should be the text of the option.'
            ),
        })
      )
      .describe('Fields to fill in'),
  },
  tabRun: async (tab, params, response) => {
    for (const field of params.fields) {
      const { locator, resolved } = await tab.refLocator({ element: field.name, ref: field.ref });
      const locatorSource = `page.${resolved}`;
      if (field.type === 'textbox' || field.type === 'slider') {
        await locator.fill(field.value);
        response.addCode(`await ${locatorSource}.fill(${quote(field.value)});`);
      } else if (field.type === 'checkbox' || field.type === 'radio') {
        await locator.setChecked(field.value === 'true');
        response.addCode(`await ${locatorSource}.setChecked(${field.value === 'true'});`);
      } else if (field.type === 'combobox') {
        await locator.selectOption({ label: field.value });
        response.addCode(`await ${locatorSource}.selectOption(${quote(field.value)});`);
      }
    }
    response.setIncludeSnapshot();
  },
});

tools.push({
  name: 'browser_select_option',
  title: 'Select option',
  description: 'Select an option in a dropdown',
  capability: 'core',
  type: 'input',
  inputSchema: {
    ...elementSchema,
    values: z
      .array(z.string())
      .describe(
        'Array of values to select in the dropdown. This can be a single value or multiple values.'
      ),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    const { locator, resolved } = await tab.refLocator(params);
    response.addCode(`await page.${resolved}.selectOption(${formatObject(params.values)});`);
    await tab.waitForCompletion(async () => {
      await locator.selectOption(params.values);
    });
  },
});

tools.push({
  name: 'browser_press_key',
  title: 'Press a key',
  description: 'Press a key on the keyboard',
  capability: 'core',
  type: 'input',
  inputSchema: {
    key: z
      .string()
      .describe('Name of the key to press or a character to generate, such as `ArrowLeft` or `a`'),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    response.addCode(`// Press ${params.key}`);
    response.addCode(`await page.keyboard.press(${quote(params.key)});`);
    await tab.waitForCompletion(async () => {
      await tab.page.pressKey(params.key);
    });
  },
});

tools.push({
  name: 'browser_hover',
  title: 'Hover mouse',
  description: 'Hover over element on page',
  capability: 'core',
  type: 'input',
  inputSchema: elementSchema,
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    const { locator, resolved } = await tab.refLocator(params);
    response.addCode(`await page.${resolved}.hover();`);
    await tab.waitForCompletion(async () => {
      await locator.hover();
    });
  },
});

tools.push({
  name: 'browser_drag',
  title: 'Drag mouse',
  description: 'Perform drag and drop between two elements',
  capability: 'core',
  type: 'input',
  inputSchema: {
    startElement: z
      .string()
      .describe('Human-readable source element description used to obtain the permission to interact with the element'),
    startRef: z.string().describe('Exact source element reference from the page snapshot'),
    endElement: z
      .string()
      .describe('Human-readable target element description used to obtain the permission to interact with the element'),
    endRef: z.string().describe('Exact target element reference from the page snapshot'),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    const [start, end] = await tab.refLocators([
      { ref: params.startRef, element: params.startElement },
      { ref: params.endRef, element: params.endElement },
    ]);
    await tab.waitForCompletion(async () => {
      await start.locator.dragTo(end.locator);
    });
    response.addCode(`await page.${start.resolved}.dragTo(page.${end.resolved});`);
  },
});

tools.push({
  name: 'browser_handle_dialog',
  title: 'Handle a dialog',
  description: 'Handle a dialog',
  capability: 'core',
  type: 'action',
  clearsModalState: 'dialog',
  inputSchema: {
    accept: z.boolean().describe('Whether to accept the dialog.'),
    promptText: z.string().optional().describe('The text of the prompt in case of a prompt dialog.'),
  },
  tabRun: async (tab, params, response) => {
    const dialogState = tab.modalStates.find((state) => state.type === 'dialog');
    if (!dialogState) throw new Error('No dialog visible');
    response.setIncludeSnapshot();
    tab.clearModalState(dialogState);
    await tab.waitForCompletion(async () => {
      if (params.accept) await dialogState.dialog.accept(params.promptText);
      else await dialogState.dialog.dismiss();
    });
  },
});

tools.push({
  name: 'browser_file_upload',
  title: 'Upload files',
  description: 'Upload one or multiple files',
  capability: 'core',
  type: 'action',
  clearsModalState: 'fileChooser',
  inputSchema: {
    paths: z
      .array(z.string())
      .optional()
      .describe(
        'The absolute paths to the files to upload. Can be single file or multiple files. If omitted, file chooser is cancelled.'
      ),
  },
  tabRun: async (tab, params, response) => {
    const modalState = tab.modalStates.find((state) => state.type === 'fileChooser');
    if (!modalState) throw new Error('No file chooser visible');
    response.setIncludeSnapshot();
    const paths = params.paths ?? [];
    response.addCode(`await fileChooser.setFiles(${JSON.stringify(paths)});`);
    tab.clearModalState(modalState);
    await tab.waitForCompletion(async () => {
      await modalState.fileChooser.setFiles(paths);
    });
  },
});

tools.push({
  name: 'browser_evaluate',
  title: 'Evaluate JavaScript',
  description: 'Evaluate JavaScript expression on page or element',
  capability: 'core',
  type: 'action',
  inputSchema: {
    function: z
      .string()
      .describe('() => { /* code */ } or (element) => { /* code */ } when element is provided'),
    element: z
      .string()
      .optional()
      .describe('Human-readable element description used to obtain permission to interact with the element'),
    ref: z.string().optional().describe('Exact target element reference from the page snapshot'),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    let locator;
    if (params.ref && params.element) {
      locator = await tab.refLocator({ ref: params.ref, element: params.element });
      response.addCode(`await page.${locator.resolved}.evaluate(${escapeWithQuotes(params.function)});`);
    } else {
      response.addCode(`await page.evaluate(${escapeWithQuotes(params.function)});`);
    }
    await tab.waitForCompletion(async () => {
      const result = locator?.locator
        ? await locator.locator._evaluateFunction(params.function)
        : await tab.page.evaluateFunction(params.function);
      response.addResult(JSON.stringify(result, null, 2) ?? 'undefined');
    });
  },
});

tools.push({
  name: 'browser_run_code',
  title: 'Run automation code',
  description:
    'Run a Playwright-style code snippet against the page facade (page.locator/getByRole/getByText, click/fill/type/press, evaluate, screenshot, mouse/keyboard, ...).',
  capability: 'core',
  type: 'action',
  inputSchema: {
    code: z
      .string()
      .describe(
        "Code snippet to run. It can access the `page` facade (and `context`) to interact with the page, make multiple statements, `await`, and `return` a value. For example: `await page.getByRole('button', { name: 'Submit' }).click();` or `return await page.title();`"
      ),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    response.addCode(params.code);
    const sandbox = {
      page: createPageFacade(tab.page),
      context: createContextFacade(tab.page.browser),
    };
    vm.createContext(sandbox);
    await tab.waitForCompletion(async () => {
      // Wrap in an async IIFE so `await` and `return` both work and rejections
      // propagate back to the MCP response instead of hanging.
      const snippet = `(async () => {\n${params.code}\n})()`;
      await vm.runInContext(snippet, sandbox);
    });
  },
});

tools.push({
  name: 'browser_snapshot',
  title: 'Page snapshot',
  description: 'Capture accessibility snapshot of the current page, this is better than screenshot',
  capability: 'core',
  type: 'readOnly',
  inputSchema: {},
  run: async (session, params, response) => {
    await session.ensureTab();
    response.setIncludeSnapshot('full');
  },
});

tools.push({
  name: 'browser_take_screenshot',
  title: 'Take a screenshot',
  description:
    "Take a screenshot of the current page. You can't perform actions based on the screenshot, use browser_snapshot for actions.",
  capability: 'core',
  type: 'readOnly',
  inputSchema: {
    type: z.enum(['png', 'jpeg']).optional().describe('Image format for the screenshot. Default is png.'),
    filename: z
      .string()
      .optional()
      .describe(
        'File name to save the screenshot to. Defaults to `page-{timestamp}.{png|jpeg}` if not specified. Prefer relative file names to stay within the output directory.'
      ),
    element: z
      .string()
      .optional()
      .describe(
        'Human-readable element description used to obtain permission to screenshot the element. If not provided, the screenshot will be taken of viewport. If element is provided, ref must be provided too.'
      ),
    ref: z
      .string()
      .optional()
      .describe(
        'Exact target element reference from the page snapshot. If not provided, the screenshot will be taken of viewport. If ref is provided, element must be provided too.'
      ),
    fullPage: z
      .boolean()
      .optional()
      .describe(
        'When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. Cannot be used with element screenshots.'
      ),
  },
  tabRun: async (tab, params, response) => {
    if (!!params.element !== !!params.ref) {
      throw new Error('Both element and ref must be provided or neither.');
    }
    if (params.fullPage && params.ref) {
      throw new Error('fullPage cannot be used with element screenshots.');
    }
    const fileType = params.type || 'png';
    const fileName = tab.session.outputFile(params.filename || dateAsFileName(fileType), {
      origin: 'llm',
    });
    const options = {
      type: fileType,
      ...(fileType === 'png' ? {} : { quality: 90 }),
      scale: 'css',
    };
    if (params.fullPage !== undefined) options.fullPage = params.fullPage;

    const isElement = Boolean(params.element && params.ref);
    const target = isElement ? params.element : params.fullPage ? 'full page' : 'viewport';
    response.addCode(`// Screenshot ${target} and save it as ${fileName}`);
    const ref = params.ref
      ? await tab.refLocator({ element: params.element || '', ref: params.ref })
      : null;
    if (ref) response.addCode(`await page.${ref.resolved}.screenshot(${formatObject(options)});`);
    else response.addCode(`await page.screenshot(${formatObject(options)});`);

    const buffer = ref ? await ref.locator.screenshot(options) : await tab.page.screenshot(options);
    await fs.promises.writeFile(fileName, buffer);
    response.addResult(`Took the ${target} screenshot and saved it as ${fileName}`);
    response.addImage({
      contentType: fileType === 'png' ? 'image/png' : 'image/jpeg',
      data: buffer,
    });
  },
});

tools.push({
  name: 'browser_console_messages',
  title: 'Get console messages',
  description: 'Returns all console messages',
  capability: 'core',
  type: 'readOnly',
  inputSchema: {
    onlyErrors: z.boolean().optional().describe('Only return error messages'),
  },
  tabRun: async (tab, params, response) => {
    const messages = tab.consoleMessages(params.onlyErrors ? 'error' : undefined);
    if (!messages.length) {
      response.addResult('No console messages recorded.');
      return;
    }
    for (const message of messages) response.addResult(message.toString());
  },
});

tools.push({
  name: 'browser_network_requests',
  title: 'List network requests',
  description: 'Returns all network requests since loading the page',
  capability: 'core',
  type: 'readOnly',
  inputSchema: {},
  tabRun: async (tab, params, response) => {
    const requests = tab.requests();
    if (!requests.length) {
      response.addResult('No network requests recorded.');
      return;
    }
    for (const request of requests) {
      let line = `[${request.method.toUpperCase()}] ${request.url}`;
      if (request.status !== undefined) {
        line += ` => [${request.status}]${request.statusText ? ' ' + request.statusText : ''}`;
      } else if (request.failed) {
        line += ` => [FAILED] ${request.failed}`;
      }
      response.addResult(line);
    }
  },
});

tools.push({
  name: 'browser_wait_for',
  title: 'Wait for',
  description: 'Wait for text to appear or disappear or a specified time to pass',
  capability: 'core',
  type: 'assertion',
  inputSchema: {
    time: z.number().optional().describe('The time to wait in seconds'),
    text: z.string().optional().describe('The text to wait for'),
    textGone: z.string().optional().describe('The text to wait for to disappear'),
  },
  tabRun: async (tab, params, response) => {
    if (!params.text && !params.textGone && params.time === undefined) {
      throw new Error('Either time, text or textGone must be provided');
    }
    if (params.time !== undefined) {
      response.addCode(`await new Promise(f => setTimeout(f, ${params.time} * 1000));`);
      await sleep(Math.min(30000, params.time * 1000));
    }
    if (params.textGone) {
      response.addCode(
        `await page.getByText(${JSON.stringify(params.textGone)}).first().waitFor({ state: 'hidden' });`
      );
      await tab.page.waitForText(params.textGone, {
        state: 'hidden',
        timeout: tab.session.config.timeoutAction,
      });
    }
    if (params.text) {
      response.addCode(
        `await page.getByText(${JSON.stringify(params.text)}).first().waitFor({ state: 'visible' });`
      );
      await tab.page.waitForText(params.text, {
        state: 'visible',
        timeout: tab.session.config.timeoutAction,
      });
    }
    response.addResult(`Waited for ${params.text || params.textGone || params.time}`);
    response.setIncludeSnapshot();
  },
});

tools.push({
  name: 'browser_tabs',
  title: 'Browser tabs',
  description: 'List, create, close, or select a browser tab.',
  capability: 'core',
  type: 'action',
  inputSchema: {
    action: z.enum(['list', 'new', 'close', 'select']).describe('Operation to perform'),
    index: z.number().optional().describe('Tab index, used for close/select. If omitted for close, current tab is closed.'),
    url: z.string().optional().describe('Optional URL to open when action is "new"'),
  },
  run: async (session, params, response) => {
    switch (params.action) {
      case 'list': {
        await session.ensureTab();
        response.setIncludeTabs();
        return;
      }
      case 'new': {
        const tab = await session.newTab();
        if (params.url) {
          const url = normalizeUrl(params.url);
          await tab.navigate(url);
          response.addCode(`await page.goto(${quote(url)});`);
        }
        response.setIncludeTabs();
        return;
      }
      case 'close': {
        await session.closeTab(params.index);
        response.setIncludeSnapshot('full');
        return;
      }
      case 'select': {
        if (params.index === undefined) throw new Error('Tab index is required');
        await session.selectTab(params.index);
        response.setIncludeSnapshot('full');
        return;
      }
      default:
        throw new Error(`Unknown tabs action: ${params.action}`);
    }
  },
});

tools.push({
  name: 'browser_resize',
  title: 'Resize browser window',
  description: 'Resize the browser window',
  capability: 'core',
  type: 'action',
  inputSchema: {
    width: z.number().describe('Width of the browser window'),
    height: z.number().describe('Height of the browser window'),
  },
  tabRun: async (tab, params, response) => {
    response.addCode(
      `await page.setViewportSize({ width: ${params.width}, height: ${params.height} });`
    );
    await tab.waitForCompletion(async () => {
      await tab.page.setViewportSize({
        width: Math.round(params.width),
        height: Math.round(params.height),
      });
    });
  },
});

tools.push({
  name: 'browser_close',
  title: 'Close browser',
  description: 'Close the page',
  capability: 'core',
  type: 'action',
  inputSchema: {},
  run: async (session, params, response) => {
    await session.closeBrowserContext();
    response.setIncludeTabs();
    response.addCode('await page.close()');
  },
});

tools.push({
  name: 'browser_status',
  title: 'Yandex browser status',
  description:
    'Show Yandex Browser automation status: launch mode, executable path, browser version, open tabs, output directory and configuration.',
  capability: 'core',
  type: 'readOnly',
  inputSchema: {},
  run: async (session, params, response) => {
    response.addResult(JSON.stringify(session.statusInfo(), null, 2));
  },
});

tools.push({
  name: 'browser_cookies',
  title: 'Manage cookies',
  description: 'Get, set or clear browser cookies for the current browser context.',
  capability: 'core',
  type: 'action',
  inputSchema: {
    action: z.enum(['get', 'set', 'clear']).optional().describe('Operation to perform (default "get")'),
    cookies: z.array(cookieSchema).optional().describe('Cookies to add when action is "set"'),
    urls: z.array(z.string()).optional().describe('Optional URLs to filter cookies for action "get"'),
  },
  run: async (session, params, response) => {
    const action = params.action || 'get';
    const browser = await session.ensureBrowser();
    if (action === 'get') {
      const cookies = await browser.getCookies(params.urls);
      response.addResult(JSON.stringify(cookies, null, 2));
    } else if (action === 'set') {
      if (!params.cookies || !params.cookies.length) {
        throw new Error('cookies array is required when action is "set"');
      }
      await browser.setCookies(params.cookies);
      response.addResult(`Added ${params.cookies.length} cookie(s).`);
    } else {
      await browser.clearCookies();
      response.addResult('Cleared all cookies.');
    }
  },
});

/* ---------------------------------- pdf ---------------------------------- */

tools.push({
  name: 'browser_pdf_save',
  title: 'Save as PDF',
  description: 'Save page as PDF (headless mode)',
  capability: 'pdf',
  type: 'readOnly',
  inputSchema: {
    filename: z
      .string()
      .optional()
      .describe(
        'File name to save the pdf to. Defaults to `page-{timestamp}.pdf` if not specified. Prefer relative file names to stay within the output directory.'
      ),
  },
  tabRun: async (tab, params, response) => {
    const fileName = tab.session.outputFile(params.filename ?? dateAsFileName('pdf'), {
      origin: 'llm',
    });
    response.addCode(`await page.pdf(${formatObject({ path: fileName })});`);
    response.addResult(`Saved page as ${fileName}`);
    try {
      await tab.page.pdf({ path: fileName });
    } catch (error) {
      const msg = String(error?.message || error);
      if (/headless/i.test(msg)) {
        throw new Error(
          'PDF generation requires headless mode. Restart the server without --headed (or set YANDEX_HEADLESS=1).'
        );
      }
      throw error;
    }
  },
});

/* --------------------------------- vision --------------------------------- */

tools.push({
  name: 'browser_mouse_move_xy',
  title: 'Move mouse',
  description: 'Move mouse to a given position',
  capability: 'vision',
  type: 'input',
  inputSchema: {
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
  },
  tabRun: async (tab, params, response) => {
    response.addCode(`// Move mouse to (${params.x}, ${params.y})`);
    response.addCode(`await page.mouse.move(${params.x}, ${params.y});`);
    await tab.waitForCompletion(async () => {
      await tab.page.mouseMove(params.x, params.y);
    });
  },
});

tools.push({
  name: 'browser_mouse_click_xy',
  title: 'Click at coordinates',
  description: 'Click left mouse button at a given position',
  capability: 'vision',
  type: 'input',
  inputSchema: {
    x: z.number().describe('X coordinate'),
    y: z.number().describe('Y coordinate'),
    button: z.enum(['left', 'right', 'middle']).optional().describe('Button to click, defaults to left'),
    clickCount: z.number().optional().describe('Number of clicks, defaults to 1'),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    response.addCode(`// Click mouse at coordinates (${params.x}, ${params.y})`);
    response.addCode(`await page.mouse.click(${params.x}, ${params.y});`);
    await tab.waitForCompletion(async () => {
      await tab.page.mouseClick(params.x, params.y, {
        button: params.button || 'left',
        clickCount: params.clickCount || 1,
      });
    });
  },
});

tools.push({
  name: 'browser_mouse_drag_xy',
  title: 'Drag mouse',
  description: 'Drag left mouse button to a given position',
  capability: 'vision',
  type: 'input',
  inputSchema: {
    startX: z.number().describe('Start X coordinate'),
    startY: z.number().describe('Start Y coordinate'),
    endX: z.number().describe('End X coordinate'),
    endY: z.number().describe('End Y coordinate'),
  },
  tabRun: async (tab, params, response) => {
    response.setIncludeSnapshot();
    response.addCode(`// Drag mouse from (${params.startX}, ${params.startY}) to (${params.endX}, ${params.endY})`);
    response.addCode(`await page.mouse.move(${params.startX}, ${params.startY});`);
    response.addCode(`await page.mouse.down();`);
    response.addCode(`await page.mouse.move(${params.endX}, ${params.endY});`);
    response.addCode(`await page.mouse.up();`);
    await tab.waitForCompletion(async () => {
      await tab.page.mouseDrag(params.startX, params.startY, params.endX, params.endY);
    });
  },
});

/* -------------------------------- testing -------------------------------- */

tools.push({
  name: 'browser_generate_locator',
  title: 'Create locator for element',
  description: 'Generate locator for the given element to use in tests',
  capability: 'testing',
  type: 'readOnly',
  inputSchema: elementSchema,
  tabRun: async (tab, params, response) => {
    const { resolved } = await tab.refLocator(params);
    response.addResult(resolved);
  },
});

tools.push({
  name: 'browser_verify_element_visible',
  title: 'Verify element visible',
  description: 'Verify element is visible on the page',
  capability: 'testing',
  type: 'assertion',
  inputSchema: {
    role: z
      .string()
      .describe('ROLE of the element. Can be found in the snapshot like this: `- {ROLE} "Accessible Name":`'),
    accessibleName: z
      .string()
      .describe('ACCESSIBLE_NAME of the element. Can be found in the snapshot like this: `- role "{ACCESSIBLE_NAME}"`'),
  },
  tabRun: async (tab, params, response) => {
    const count = await tab.page.countByRole(params.role, params.accessibleName);
    if (count === 0) {
      response.addError(
        `Element with role "${params.role}" and accessible name "${params.accessibleName}" not found`
      );
      return;
    }
    response.addCode(
      `await expect(page.getByRole(${escapeWithQuotes(params.role)}, { name: ${escapeWithQuotes(params.accessibleName)} })).toBeVisible();`
    );
    response.addResult('Done');
  },
});

tools.push({
  name: 'browser_verify_text_visible',
  title: 'Verify text visible',
  description:
    'Verify text is visible on the page. Prefer browser_verify_element_visible if possible.',
  capability: 'testing',
  type: 'assertion',
  inputSchema: {
    text: z
      .string()
      .describe('TEXT to verify. Can be found in the snapshot like this: `- role "Accessible Name": {TEXT}` or like this: `- text: {TEXT}`'),
  },
  tabRun: async (tab, params, response) => {
    const visible = await tab.page.hasVisibleText(params.text);
    if (!visible) {
      response.addError('Text not found');
      return;
    }
    response.addCode(
      `await expect(page.getByText(${escapeWithQuotes(params.text)})).toBeVisible();`
    );
    response.addResult('Done');
  },
});

tools.push({
  name: 'browser_verify_list_visible',
  title: 'Verify list visible',
  description: 'Verify list is visible on the page',
  capability: 'testing',
  type: 'assertion',
  inputSchema: {
    element: z.string().describe('Human-readable list description'),
    ref: z.string().describe('Exact target element reference that points to the list'),
    items: z.array(z.string()).describe('Items to verify'),
  },
  tabRun: async (tab, params, response) => {
    const { locator } = await tab.refLocator({ ref: params.ref, element: params.element });
    const itemTexts = [];
    for (const item of params.items) {
      const itemLocator = locator.getByText(item);
      if ((await itemLocator.count()) === 0) {
        response.addError(`Item "${item}" not found`);
        return;
      }
      itemTexts.push(await itemLocator.textContent());
    }
    const ariaSnapshot = `\`
- list:
${itemTexts.map((t) => `  - listitem: ${escapeWithQuotes(t, '"')}`).join('\n')}
\``;
    response.addCode(`await expect(page.locator('body')).toMatchAriaSnapshot(${ariaSnapshot});`);
    response.addResult('Done');
  },
});

tools.push({
  name: 'browser_verify_value',
  title: 'Verify value',
  description: 'Verify element value',
  capability: 'testing',
  type: 'assertion',
  inputSchema: {
    type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']).describe('Type of the element'),
    element: z.string().describe('Human-readable element description'),
    ref: z.string().describe('Exact target element reference that points to the element'),
    value: z.string().describe('Value to verify. For checkbox, use "true" or "false".'),
  },
  tabRun: async (tab, params, response) => {
    const { locator, resolved } = await tab.refLocator({ ref: params.ref, element: params.element });
    const locatorSource = `page.${resolved}`;
    if (params.type === 'textbox' || params.type === 'slider' || params.type === 'combobox') {
      const value = await locator.inputValue();
      if (value !== params.value) {
        response.addError(`Expected value "${params.value}", but got "${value}"`);
        return;
      }
      response.addCode(`await expect(${locatorSource}).toHaveValue(${quote(params.value)});`);
    } else if (params.type === 'checkbox' || params.type === 'radio') {
      const value = await locator.isChecked();
      if (value !== (params.value === 'true')) {
        response.addError(`Expected value "${params.value}", but got "${value}"`);
        return;
      }
      const matcher = value ? 'toBeChecked' : 'not.toBeChecked';
      response.addCode(`await expect(${locatorSource}).${matcher}();`);
    }
    response.addResult('Done');
  },
});

/* -------------------------------- tracing -------------------------------- */

tools.push({
  name: 'browser_start_tracing',
  title: 'Start tracing',
  description: 'Start tracing the browser context (screenshots and DOM snapshots)',
  capability: 'tracing',
  type: 'readOnly',
  inputSchema: {},
  run: async (session, params, response) => {
    if (session.tracing) {
      response.addResult('Tracing is already running.');
      return;
    }
    await session.startTracing();
    response.addResult('Tracing started. Use browser_stop_tracing to save the trace file.');
  },
});

tools.push({
  name: 'browser_stop_tracing',
  title: 'Stop tracing',
  description: 'Stop tracing and save a Chrome trace JSON file into the output directory',
  capability: 'tracing',
  type: 'readOnly',
  inputSchema: {},
  run: async (session, params, response) => {
    if (!session.tracing) {
      response.addError('Tracing is not running. Use browser_start_tracing first.');
      return;
    }
    const tracePath = session.outputFile(`traces/trace-${Date.now()}.json`, { origin: 'code' });
    await session.stopTracing(tracePath);
    response.addResult(`Tracing stopped. Trace saved to ${tracePath}`);
  },
});

/* -------------------------------------------------------------------------- */
/*                                  execution                                 */
/* -------------------------------------------------------------------------- */

export const ALL_TOOLS = tools;

export function toolsForCaps(caps) {
  const enabled = new Set(caps);
  return tools.filter((tool) => enabled.has(tool.capability) || tool.capability === 'core');
}

/**
 * Executes a tool against the session. Tab tools are guarded by modal state
 * rules copied from Playwright MCP: when a dialog/file chooser is open, only
 * the matching handler may run; handlers that require a modal check for it.
 */
export async function executeTool(session, tool, params, response) {
  if (!tool.tabRun) {
    return await tool.run(session, params, response);
  }
  const tab = await session.ensureTab();
  const modalTypes = tab.modalStates.map((state) => state.type);
  if (tool.clearsModalState && !modalTypes.includes(tool.clearsModalState)) {
    response.addError(
      `Error: The tool "${tool.name}" can only be used when there is related modal state present.\n` +
        tab.modalStatesMarkdown().join('\n')
    );
    return;
  }
  if (!tool.clearsModalState && modalTypes.length) {
    response.addError(
      `Error: Tool "${tool.name}" does not handle the modal state.\n` +
        tab.modalStatesMarkdown().join('\n')
    );
    return;
  }
  return await tool.tabRun(tab, params, response);
}
