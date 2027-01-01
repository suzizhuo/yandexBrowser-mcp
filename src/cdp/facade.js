import fs from 'node:fs';
import { sleep } from '../utils.js';

/**
 * Small Playwright-like facade over CdpPage / CdpBrowser used by
 * browser_run_code. Supports the common subset of page/locator APIs:
 *
 *   await page.getByRole('button', { name: 'Submit' }).click();
 *   await page.locator('#file').setInputFiles?.(...)  -- not supported
 *   await page.locator('#name').fill('Bob');
 *   return await page.title();
 */
export class DomLocator {
  constructor(page, query, index = 0) {
    this.page = page;
    this.query = query;
    this.index = index;
  }

  describe() {
    return JSON.stringify(this.query);
  }

  _clone(index) {
    return new DomLocator(this.page, this.query, index);
  }

  first() {
    return this._clone(0);
  }

  nth(index) {
    return this._clone(index);
  }

  last() {
    return this._clone(-1);
  }

  async _resolveIndex() {
    if (this.index !== -1) return this.index;
    const count = await this.page.countQuery(this.query);
    return count - 1;
  }

  async _resolve({ timeout } = {}) {
    const deadline = Date.now() + (timeout ?? this.page.config.timeoutAction);
    const index = await this._resolveIndex();
    if (index < 0) {
      throw new Error(`Locator ${this.describe()} resolved to no element within ${timeout ?? this.page.config.timeoutAction}ms`);
    }
    while (Date.now() < deadline) {
      const objectId = await this.page.queryObject(this.query, index).catch(() => null);
      if (objectId) return { objectId };
      await sleep(50);
    }
    throw new Error(`Locator ${this.describe()} resolved to no element within ${timeout ?? this.page.config.timeoutAction}ms`);
  }

  async click(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.clickTarget(target, {
      button: options.button || 'left',
      clickCount: options.clickCount || 1,
      modifiers: options.modifiers || [],
      timeout: options.timeout,
    });
  }

  async dblclick(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.clickTarget(target, {
      button: options.button || 'left',
      clickCount: 2,
      modifiers: options.modifiers || [],
      timeout: options.timeout,
    });
  }

  async hover(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.hoverTarget(target, { timeout: options.timeout });
  }

  async fill(text, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.fillTarget(target, text, { timeout: options.timeout });
  }

  async type(text, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.typeTarget(target, text, { timeout: options.timeout });
  }

  async pressSequentially(text, options = {}) {
    return await this.type(text, options);
  }

  async press(key, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.pressTarget(target, key, { timeout: options.timeout });
  }

  async check(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.setCheckedTarget(target, true, { timeout: options.timeout });
  }

  async uncheck(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.setCheckedTarget(target, false, { timeout: options.timeout });
  }

  async setChecked(checked, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    await this.page.setCheckedTarget(target, Boolean(checked), { timeout: options.timeout });
  }

  async isChecked() {
    const target = await this._resolve();
    return await this.page.isCheckedTarget(target);
  }

  async isVisible() {
    try {
      const target = await this._resolve({ timeout: Math.min(500, this.page.config.timeoutAction) });
      return await this.page.isVisibleTarget(target);
    } catch {
      return false;
    }
  }

  async selectOption(values, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    return await this.page.selectOptionTarget(target, values, { timeout: options.timeout });
  }

  async textContent(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    return await this.page.textContentTarget(target, { timeout: options.timeout });
  }

  async innerText(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    return await this.page.callOn(
      target.objectId,
      'function(){ return this.innerText; }',
      [],
      { timeout: options.timeout ?? this.page.config.timeoutAction }
    );
  }

  async inputValue(options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    return await this.page.inputValueTarget(target, { timeout: options.timeout });
  }

  async getAttribute(name, options = {}) {
    const target = await this._resolve({ timeout: options.timeout });
    return await this.page.callOn(
      target.objectId,
      'function(name){ return this.getAttribute(name); }',
      [name],
      { timeout: options.timeout ?? this.page.config.timeoutAction }
    );
  }

  async count() {
    return await this.page.countQuery(this.query);
  }

  async evaluate(fnDeclaration, arg) {
    const target = await this._resolve();
    const result = await this.page.send(
      'Runtime.callFunctionOn',
      {
        objectId: target.objectId,
        functionDeclaration: fnDeclaration,
        arguments: [{ objectId: target.objectId }, { value: arg }],
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      },
      { timeout: this.page.config.timeoutAction }
    );
    if (result.exceptionDetails) {
      const e = result.exceptionDetails.exception || {};
      throw new Error(e.description || e.value || result.exceptionDetails.text || 'evaluate failed');
    }
    return result.result?.value;
  }

  async screenshot(options = {}) {
    const target = await this._resolve();
    const buffer = await this.page.elementScreenshot(target, {
      type: options.type || 'png',
      quality: options.quality,
    });
    if (options.path) await fs.promises.writeFile(options.path, buffer);
    return buffer;
  }

  async waitFor(options = {}) {
    const state = options.state || 'visible';
    const timeout = options.timeout ?? this.page.config.timeoutAction;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = await this._resolveIndex();
      const objectId =
        index >= 0 ? await this.page.queryObject(this.query, index).catch(() => null) : null;
      if (state === 'attached') {
        if (objectId) return;
      } else if (state === 'detached') {
        if (!objectId) return;
      } else {
        const visible = objectId ? await this.page.isVisibleTarget({ objectId }).catch(() => false) : false;
        if (state === 'visible' && visible) return;
        if (state === 'hidden' && (!objectId || !visible)) return;
      }
      await sleep(50);
    }
    throw new Error(`locator.waitFor: Timeout ${timeout}ms exceeded waiting for ${state}: ${this.describe()}`);
  }
}

export function createPageFacade(page) {
  const locator = (selector) => new DomLocator(page, { css: selector }, 0);

  const facade = {
    _page: page,
    locator,
    getByRole(role, options = {}) {
      return new DomLocator(
        page,
        { role, name: options.name, exact: Boolean(options.exact) },
        0
      );
    },
    getByText(text, options = {}) {
      return new DomLocator(page, { text, exact: Boolean(options.exact) }, 0);
    },
    getByLabel(text, options = {}) {
      return new DomLocator(page, { label: text, exact: Boolean(options.exact) }, 0);
    },
    getByPlaceholder(text) {
      return new DomLocator(page, { placeholder: text }, 0);
    },
    getByTestId(id) {
      return new DomLocator(page, { testId: id }, 0);
    },
    async goto(url) {
      await page.navigate(url);
    },
    async title() {
      return await page.title();
    },
    url() {
      return page.currentUrl();
    },
    async content() {
      return await page.evaluate('document.documentElement.outerHTML');
    },
    async evaluate(fn, arg) {
      if (typeof fn === 'string') return await page.evaluate(fn);
      if (arg === undefined) return await page.evaluateFunction(fn);
      return await page.evaluateFunction(fn, arg);
    },
    waitForTimeout(ms) {
      return sleep(Number(ms) || 0);
    },
    async waitForLoadState(state = 'load', options = {}) {
      await page.waitForLoadState(state, { timeout: options.timeout });
    },
    async waitForSelector(selector, options = {}) {
      const loc = locator(selector);
      await loc.waitFor(options);
      return loc;
    },
    async click(selector, options = {}) {
      await locator(selector).click(options);
    },
    async dblclick(selector, options = {}) {
      await locator(selector).dblclick(options);
    },
    async fill(selector, value, options = {}) {
      await locator(selector).fill(value, options);
    },
    async type(selector, value, options = {}) {
      await locator(selector).type(value, options);
    },
    async press(selector, key, options = {}) {
      await locator(selector).press(key, options);
    },
    async hover(selector, options = {}) {
      await locator(selector).hover(options);
    },
    async check(selector, options = {}) {
      await locator(selector).check(options);
    },
    async uncheck(selector, options = {}) {
      await locator(selector).uncheck(options);
    },
    async selectOption(selector, values, options = {}) {
      return await locator(selector).selectOption(values, options);
    },
    async textContent(selector, options = {}) {
      return await locator(selector).textContent(options);
    },
    async innerText(selector, options = {}) {
      return await locator(selector).innerText(options);
    },
    async inputValue(selector, options = {}) {
      return await locator(selector).inputValue(options);
    },
    async getAttribute(selector, name, options = {}) {
      return await locator(selector).getAttribute(name, options);
    },
    async reload() {
      await page.reload();
    },
    async goBack() {
      return await page.goBack();
    },
    async goForward() {
      return await page.goForward();
    },
    async close() {
      await page.close();
    },
    setViewportSize(size) {
      return page.setViewportSize(size);
    },
    bringToFront() {
      return page.bringToFront();
    },
    async screenshot(options = {}) {
      const buffer = await page.screenshot({
        type: options.type || 'png',
        quality: options.quality,
        fullPage: Boolean(options.fullPage),
      });
      if (options.path) await fs.promises.writeFile(options.path, buffer);
      return buffer;
    },
    keyboard: {
      async press(key) {
        await page.pressKey(key);
      },
      async type(text) {
        for (const ch of String(text)) await page.pressKey(ch);
      },
      async insertText(text) {
        await page.send('Input.insertText', { text: String(text) }, { timeout: 0 });
      },
    },
    mouse: {
      async move(x, y) {
        await page.mouseMove(x, y);
      },
      async click(x, y, options = {}) {
        await page.mouseClick(x, y, options);
      },
      async down(button = 'left') {
        await page.mouseDown(button);
      },
      async up(button = 'left') {
        await page.mouseUp(button);
      },
    },
  };
  return facade;
}

export function createContextFacade(browser) {
  return {
    _browser: browser,
    async cookies(urls) {
      return await browser.getCookies(urls);
    },
    async addCookies(cookies) {
      await browser.setCookies(cookies);
    },
    async clearCookies() {
      await browser.clearCookies();
    },
    async newPage() {
      const page = await browser.newPage();
      return createPageFacade(page);
    },
    pages() {
      return browser.pages().map((p) => createPageFacade(p));
    },
  };
}
