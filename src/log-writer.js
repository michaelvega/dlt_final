/**
 * Append-only game log: observations → run directory / log.txt.
 *
 * The log is the agent's only memory. Every section uses a stable marker
 * so the agent can grep for it and code can parse it back exactly:
 *
 *   [STEP n]
 *   [ACTION] CLICK button "Compose"
 *   [URL] https://mail.google.com/mail/u/0/#inbox
 *   [ARIA]
 *   - heading "Inbox"
 *   - button "Compose"
 *   ...
 *   [END ARIA]
 *   [EXPECT] dialog 'New Message' appeared
 *   [MATCH] true
 *   [SCREENSHOT] screenshots/2026-08-09T14-32-05__step-3.png
 *   [DIFF] +dialog 'New Message'
 *
 *   [PLAN] invocation 3
 *   Click compose to open new message dialog, then fill recipients
 *   [END PLAN]
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Compare two ARIA snapshot strings and return a human-readable diff.
 * Lines starting with + are new, - are removed.
 */
export function diffAria(before, after) {
  if (!before || !after) return null;
  const beforeLines = new Set(before.split('\n').map(l => l.trim()).filter(Boolean));
  const afterLines = new Set(after.split('\n').map(l => l.trim()).filter(Boolean));
  const added = [...afterLines].filter(l => !beforeLines.has(l));
  const removed = [...beforeLines].filter(l => !afterLines.has(l));
  if (!added.length && !removed.length) return 'none';
  const parts = [];
  if (removed.length) parts.push(...removed.slice(0, 10).map(l => `-${l}`));
  if (added.length) parts.push(...added.slice(0, 10).map(l => `+${l}`));
  if (added.length > 10 || removed.length > 10) parts.push(`... (${added.length} added, ${removed.length} removed total)`);
  return parts.join('\n');
}

export class LogWriter {
  constructor(logsDir) {
    this.path = path.join(logsDir, 'log.txt');
    this._ensure();
  }

  _ensure() {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    if (!fs.existsSync(this.path)) fs.writeFileSync(this.path, '');
  }

  /** Append one step to the log. */
  appendStep({ step, action, url, expect, matched, screenshotPath }) {
    const lines = [`[STEP ${step}]`, `[ACTION] ${action}`, `[URL] ${url}`];
    if (expect) lines.push(`[EXPECT] ${expect}`);
    lines.push(`[MATCH] ${matched}`);
    if (screenshotPath) lines.push(`[SCREENSHOT] ${path.basename(screenshotPath)}`);
    this._append(lines.join('\n') + '\n\n');
  }

  /** Append the agent's stated plan. */
  appendPlan(invocation, planText) {
    this._append(`[PLAN] invocation ${invocation}\n${planText.trim()}\n[END PLAN]\n\n`);
  }

  _append(text) {
    fs.appendFileSync(this.path, text, 'utf-8');
  }
}

/**
 * Parse the log into structured step records.
 * Returns [{ step, action, url, aria, expect, matched, screenshot }]
 */
export function parseLog(filePath) {
  const text = fs.readFileSync(filePath, 'utf-8');
  const steps = [];
  let current = null;
  let inAria = false;
  let inPlan = false;

  let inDom = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inPlan) {
      if (line === '[END PLAN]') inPlan = false;
      continue;
    }
    if (line.startsWith('[PLAN]')) { inPlan = true; continue; }
    if (line.startsWith('[STEP ')) {
      if (current) steps.push(current);
      current = { step: parseInt(line.slice(6, -1)), action: '', url: '', aria: '', dom: '', expect: '', matched: true, screenshot: '' };
      inAria = false; inDom = false;
      continue;
    }
    if (!current) continue;

    if (line === '[DOM]') { inDom = true; continue; }
    if (line === '[END DOM]') { inDom = false; continue; }
    if (inDom) { current.dom += raw + '\n'; continue; }

    if (line === '[ARIA]') { inAria = true; continue; }
    if (line === '[END ARIA]') { inAria = false; continue; }
    if (inAria) { current.aria += raw + '\n'; continue; }

    if (line.startsWith('[ACTION] ')) current.action = line.slice(9);
    else if (line.startsWith('[URL] ')) current.url = line.slice(6);
    else if (line.startsWith('[EXPECT] ')) current.expect = line.slice(9);
    else if (line.startsWith('[MATCH] ')) current.matched = line.slice(8) === 'true';
    else if (line.startsWith('[SCREENSHOT] ')) current.screenshot = line.slice(13);
  }
  if (current) steps.push(current);
  return steps.map(s => ({ ...s, aria: s.aria.trim(), dom: s.dom.trim() }));
}
