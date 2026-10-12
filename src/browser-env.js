/**
 * Playwright browser environment.
 * Uses real Chrome with your persistent profile (michaelvega8888@gmail.com)
 * to avoid bot detection. Falls back to bundled Chromium with --no-profile.
 */
import { chromium } from 'playwright';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const CHROME_PROFILE_DIR = path.join(
  os.homedir(),
  'Library', 'Application Support', 'Google', 'Chrome', 'Default'
);
const CHROME_EXEC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export class BrowserEnv {
  /**
   * @param {object} opts
   * @param {boolean} [opts.headless=false]
   * @param {number} [opts.slowMo=200]
   * @param {number} [opts.width=1280]
   * @param {number} [opts.height=720]
   * @param {boolean} [opts.useRealChrome=true] — use your real Chrome profile
   */
  constructor(opts = {}) {
    this.headless = opts.headless ?? false;
    this.slowMo = opts.slowMo ?? 200;
    this.viewport = { width: opts.width ?? 1280, height: opts.height ?? 720 };
    this.useRealChrome = opts.useRealChrome ?? true;
    this.browser = null;
    this.context = null;
    this.page = null;
    this._persistent = false;
  }

  /** Launch browser. Stores page ref globally for browser_eval tool access. */
  async launch() {
    const result = await this._doLaunch();
    // Expose page for browser_eval tool in llm.js
    globalThis.__retrodict_page = this.page;
    return result;
  }

  async _doLaunch() {
    const profileExists = fs.existsSync(CHROME_PROFILE_DIR);

    if (this.useRealChrome && profileExists && !this.headless) {
      // Real Chrome with your persistent profile — cookies, logins, extensions
      console.log('🧠 Using real Chrome profile: ' + CHROME_PROFILE_DIR);
      this.context = await chromium.launchPersistentContext(CHROME_PROFILE_DIR, {
        executablePath: CHROME_EXEC,
        headless: false,
        slowMo: this.slowMo,
        viewport: this.viewport,
        args: [
          '--disable-blink-features=AutomationControlled',
        ],
      });
      this.browser = this.context.browser();
      this._persistent = true;
    } else {
      // Bundled Chromium (headless or no profile available)
      if (!profileExists && this.useRealChrome) {
        console.log('⚠️  Real Chrome profile not found, using bundled Chromium');
      }
      this.browser = await chromium.launch({
        headless: this.headless,
        slowMo: this.slowMo,
      });
      this.context = await this.browser.newContext({ viewport: this.viewport });
      this._persistent = false;
    }

    // If persistent context already has pages, use the first one; else create new
    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

    return this;
  }

  /** Navigate to a URL. Returns the ARIA snapshot after load. */
  async goto(url) {
    return this._navigateSafe(url);
  }

  async _navigateSafe(url, retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        if (this.page && !this.page.isClosed()) {
          await this.page.goto(url, { waitUntil: 'load', timeout: 30000 });
        } else {
          this.page = await this.context.newPage();
          await this.page.goto(url, { waitUntil: 'load', timeout: 30000 });
        }
        await this.page.waitForTimeout(1500);
        return this.snapshot();
      } catch (err) {
        if (attempt < retries && this.context) {
          try { this.page = await this.context.newPage(); } catch {}
        } else {
          throw err;
        }
      }
    }
    return '';
  }

  /** ARIA snapshot of current page. */
  async snapshot() {
    if (!this.page) return '';
    try { return await this.page.locator('body').ariaSnapshot() || ''; } catch { return ''; }
  }

  /** Compact DOM summary: interactive elements + their attributes. ~1-3KB. */
  async domSummary() {
    if (!this.page) return '';
    try {
      return await this.page.evaluate(() => {
        const interactive = 'input,button,textarea,select,a[href],div[role],div[aria-label],div[data-tooltip],div[gh],span[role]';
        const els = document.querySelectorAll(interactive);
        const seen = new Set();
        const lines = [];
        for (const el of els) {
          const tag = el.tagName.toLowerCase();
          const text = (el.textContent || '').trim().slice(0, 40);
          const id = el.id ? '#' + el.id : '';
          const cls = (el.className && typeof el.className === 'string') ? '.' + el.className.split(' ').slice(0, 2).join('.') : '';
          const aria = el.getAttribute('aria-label') || '';
          const role = el.getAttribute('role') || '';
          const tooltip = el.getAttribute('data-tooltip') || '';
          const type = el.getAttribute('type') || '';
          const placeholder = el.getAttribute('placeholder') || '';
          const gh = el.getAttribute('gh') || '';
          const href = el.getAttribute('href') || '';
          const visible = el.offsetParent !== null;

          const parts = [tag + id + cls];
          if (text) parts.push('"' + text + '"');
          if (aria) parts.push('[aria-label="' + aria + '"]');
          if (role) parts.push('[role="' + role + '"]');
          if (tooltip) parts.push('[data-tooltip="' + tooltip + '"]');
          if (type) parts.push('[type="' + type + '"]');
          if (placeholder) parts.push('[placeholder="' + placeholder + '"]');
          if (gh) parts.push('[gh="' + gh + '"]');
          if (href && tag === 'a') parts.push('href="' + href.slice(0, 50) + '"');
          if (!visible) parts.push('(hidden)');

          const key = parts.join(' ');
          if (!seen.has(key) && (text || aria || tooltip || id)) {
            seen.add(key);
            lines.push(parts.join(' '));
          }
          if (lines.length > 80) break; // cap at ~80 entries
        }
        return lines.join('\n');
      }) || '';
    } catch { return ''; }
  }

  /** Full-page screenshot. */
  async screenshot() {
    if (!this.page) return null;
    return this.page.screenshot({ fullPage: true, type: 'png' });
  }

  url() { return this.page?.url() || ''; }

  // ── Selector resolution ──────────────────────────────────────────

  _resolveLocator(selector) {
    if (!selector) return this.page.locator('body');
    if (/^[#.]/.test(selector) || /^\[/.test(selector)) return this.page.locator(selector);
    try { return this.page.locator(selector); } catch {}
    const qm = selector.match(/^(\w+)\s+['"](.+?)['"]$/);
    if (qm) return this.page.locator(qm[1] + ':has-text("' + qm[2] + '")');
    const noQ = selector.match(/^(\w+)\s+(.+)$/);
    if (noQ && !/[#.\[>:+~]/.test(selector)) return this.page.locator(noQ[1] + ':has-text("' + noQ[2] + '")');
    return this.page.locator('text=' + selector);
  }

  // ── Execute one action ───────────────────────────────────────────

  async step(planned) {
    const { action, selector, value } = planned;
    const page = this.page;
    if (!page) throw new Error('Browser not launched');

    switch (action) {
      case 'CLICK': {
        await this._resolveLocator(selector).first().click({ timeout: 10000 });
        break;
      }
      case 'TYPE': {
        await this._resolveLocator(selector).first().fill(value || '', { timeout: 10000 });
        break;
      }
      case 'NAVIGATE': {
        return this._navigateSafe(value || 'about:blank');
      }
      case 'SCROLL': {
        if (value === 'down') await page.keyboard.press('PageDown');
        else if (value === 'up') await page.keyboard.press('PageUp');
        else await page.evaluate(v => window.scrollBy(0, parseInt(v) || 300), value || '300');
        break;
      }
      case 'WAIT': {
        await page.waitForTimeout(parseInt(value) || 1000);
        break;
      }
      case 'PRESS': {
        await page.keyboard.press(value || 'Enter');
        break;
      }
      case 'HOVER': {
        await this._resolveLocator(selector).first().hover({ timeout: 5000 });
        break;
      }
      case 'SCREENSHOT': { break; }
      default:
        throw new Error('Unknown action: ' + action);
    }

    await page.waitForTimeout(300);
    return this.snapshot();
  }

  // ── Duplicate tab for experiments ────────────────────────────────

  async duplicateTab() {
    const newPage = await this.context.newPage();
    await newPage.goto(this.url(), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await newPage.waitForTimeout(1000);
    const dup = new BrowserEnv({ headless: this.headless, slowMo: 0, useRealChrome: false });
    dup.browser = this.browser;
    dup.context = this.context;
    dup.page = newPage;
    dup._persistent = this._persistent;
    return dup;
  }

  async closeTab() {
    if (this.page && !this.page.isClosed()) await this.page.close();
  }

  async close() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.context = null;
      this.page = null;
    }
  }
}
