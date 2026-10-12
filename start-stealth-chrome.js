#!/usr/bin/env node
/**
 * Launch Playwright's bundled Chromium with stealth anti-detection flags.
 * This is the test/automation browser — NOT your real profile — but hardened
 * against basic bot detection.
 *
 * Usage: node start-stealth-chrome.js
 */

import { chromium } from 'playwright';

async function main() {
  console.log('🥷 Launching stealth Chromium...');

  const browser = await chromium.launch({
    headless: false,
    slowMo: 0,
    args: [
      // Anti-detection flags
      '--disable-blink-features=AutomationControlled',
      '--disable-features=IsolateOrigins,site-per-process',
      '--no-sandbox',
      '--disable-web-security',
      '--disable-features=BlockInsecurePrivateNetworkRequests',
      // Mask as regular browser
      '--window-size=1280,720',
      '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    // Standard browser look
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'America/New_York',
    // Realistic viewport
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: false,
  });

  // Patch navigator.webdriver
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    // Overwrite the plugins array — empty plugins is a puppeteer/playwright tell
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    // Overwrite languages
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
  });

  const page = await context.newPage();
  await page.goto('https://bot.sannysoft.com', { waitUntil: 'load' });
  console.log('✅ Stealth Chromium open. Check the page for detection results.');
  console.log('   Green = undetected. Yellow/Red = detected.');
  console.log('   Close the browser or press Ctrl+C to exit.');
  console.log();

  await new Promise(() => {});
}

main().catch(err => {
  console.error('💥', err.message);
  process.exit(1);
});
