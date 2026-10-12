#!/usr/bin/env node
/**
 * Launch real Chrome with your Default profile (michaelvega8888@gmail.com).
 * Opens to Gmail already signed in. Use for manual browsing or as a test
 * that the profile loads correctly.
 *
 * Usage: node start-real-chrome.js
 */

import { chromium } from 'playwright';
import path from 'node:path';
import os from 'node:os';

const PROFILE_DIR = path.join(
  os.homedir(),
  'Library', 'Application Support', 'Google', 'Chrome', 'Default'
);

async function main() {
  console.log('🔍 Profile:', PROFILE_DIR);

  // Find the real Chrome executable
  const { existsSync } = await import('node:fs');
  const execPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

  if (!existsSync(execPath)) {
    console.error('❌ Chrome not found at ' + execPath);
    process.exit(1);
  }

  console.log('🧠 Launching real Chrome with your profile...');
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: execPath,        // use real Chrome, not bundled Chromium
    headless: false,
    slowMo: 0,
    viewport: { width: 1280, height: 720 },
    args: [
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://mail.google.com', { waitUntil: 'load' });

  console.log('✅ Real Chrome open with your profile. You should be signed in already.');
  console.log('   Close the browser window or press Ctrl+C to exit.');
  console.log();

  // Keep alive
  await new Promise(() => {});
}

main().catch(err => {
  console.error('💥', err.message);
  process.exit(1);
});
