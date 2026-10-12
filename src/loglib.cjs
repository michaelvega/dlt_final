/**
 * loglib — browser equivalent of the Retrodict arclog.py helper.
 * Copied into each run workspace so the agent can `require('./loglib')`
 * from the run_js tool for structured access to the log.
 *
 * Parses log.txt into structured objects the agent can query, diff,
 * and test hypotheses against — without hand-parsing ARIA text.
 */
const fs = require('fs');
const path = require('path');

// ── Parse log.txt into structured steps ───────────────────────────────

function load(logPath = 'logs/log.txt') {
  const text = fs.readFileSync(logPath, 'utf-8');
  const steps = [];
  let current = null;
  let inAria = false;
  let inPlan = false;

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inPlan) {
      if (line === '[END PLAN]') inPlan = false;
      continue;
    }
    if (line.startsWith('[PLAN]')) { inPlan = true; continue; }
    if (line.startsWith('[STEP ')) {
      if (current) steps.push(current);
      current = {
        step: parseInt(line.slice(6, -1)),
        action: '', url: '', aria: '', expect: '',
        matched: true, screenshot: '', plan: '',
      };
      inAria = false;
      continue;
    }
    if (!current) continue;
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
  return steps;
}

// ── ARIA snapshot helpers ─────────────────────────────────────────────

/** Parse an ARIA snapshot string into a flat list of elements. */
function parseAria(snapshot) {
  if (!snapshot) return [];
  return snapshot.split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(line => {
      // Extract type, label, and attributes
      const indent = line.match(/^(\s*)/)[1].length;
      const trimmed = line.trim();

      // Patterns: "button \"Label\"", "heading \"Text\" [level=1]", "textbox \"placeholder\"", "text: Content"
      const buttonMatch = trimmed.match(/^button\s+"([^"]*)"/);
      if (buttonMatch) return { type: 'button', label: buttonMatch[1], indent, raw: trimmed };

      const headingMatch = trimmed.match(/^heading\s+"([^"]*)"\s*\[level=(\d+)\]/);
      if (headingMatch) return { type: 'heading', label: headingMatch[1], level: parseInt(headingMatch[2]), indent, raw: trimmed };

      const textboxMatch = trimmed.match(/^textbox\s+"([^"]*)"(?::\s*(.*))?$/);
      if (textboxMatch) return { type: 'textbox', label: textboxMatch[1], value: textboxMatch[2] || '', indent, raw: trimmed };

      const linkMatch = trimmed.match(/^link\s+"([^"]*)"/);
      if (linkMatch) return { type: 'link', label: linkMatch[1], indent, raw: trimmed };

      const textMatch = trimmed.match(/^text:\s*(.*)/);
      if (textMatch) return { type: 'text', content: textMatch[1], indent, raw: trimmed };

      const comboboxMatch = trimmed.match(/^combobox\s+"([^"]*)"/);
      if (comboboxMatch) return { type: 'combobox', label: comboboxMatch[1], indent, raw: trimmed };

      const listMatch = trimmed.match(/^list(?:item)?:/);
      if (listMatch) return { type: 'list', indent, raw: trimmed };

      const imgMatch = trimmed.match(/^(?:img|image)\s+"([^"]*)"/);
      if (imgMatch) return { type: 'image', label: imgMatch[1], indent, raw: trimmed };

      const dialogMatch = trimmed.match(/^dialog(?:\s+"([^"]*)")?/);
      if (dialogMatch) return { type: 'dialog', label: dialogMatch[1] || '', indent, raw: trimmed };

      const genericMatch = trimmed.match(/^(\w+)(?::\s*(.*))?$/);
      if (genericMatch) return { type: genericMatch[1], label: genericMatch[2] || '', indent, raw: trimmed };

      return { type: 'unknown', label: trimmed, indent, raw: trimmed };
    });
}

/** Find elements in an ARIA snapshot matching criteria. */
function find(aria, criteria) {
  const elements = typeof aria === 'string' ? parseAria(aria) : aria;
  return elements.filter(el => {
    for (const [key, val] of Object.entries(criteria)) {
      if (el[key] !== val) return false;
    }
    return true;
  });
}

/** Check if an ARIA snapshot contains a pattern (string match). */
function contains(aria, pattern) {
  return (aria || '').includes(pattern);
}

/** Get the text content of an ARIA snapshot (all text lines concatenated). */
function textContent(aria) {
  const elements = typeof aria === 'string' ? parseAria(aria) : aria;
  return elements
    .map(el => el.content || el.label || '')
    .filter(Boolean)
    .join(' ');
}

// ── Hypothesis testing (RETRODICTION) ─────────────────────────────────

/**
 * Test a hypothesis against every recorded ARIA snapshot in the log.
 *
 * A hypothesis is a function: (aria, step) => true/false.
 * Returns { consistent, evidence, contradictions }.
 * "consistent" means EVERY step's ARIA snapshot satisfies the hypothesis.
 * Even one contradiction falsifies it.
 */
function retrodict(logPath, hypothesis) {
  const steps = load(logPath);
  const results = [];
  for (const step of steps) {
    if (!step.aria) continue;
    const matches = hypothesis(step.aria, step);
    results.push({ step: step.step, action: step.action, matches });
  }
  const contradictions = results.filter(r => !r.matches);
  return {
    consistent: contradictions.length === 0,
    evidence: results.filter(r => r.matches).length,
    contradictions,
  };
}

/**
 * Diff two steps' ARIA snapshots — what appeared and disappeared.
 */
function diffAria(before, after) {
  if (!before || !after) return { added: [], removed: [], identical: before === after };
  const bLines = new Set(before.split('\n').map(l => l.trim()).filter(Boolean));
  const aLines = new Set(after.split('\n').map(l => l.trim()).filter(Boolean));
  const added = [...aLines].filter(l => !bLines.has(l));
  const removed = [...bLines].filter(l => !aLines.has(l));
  return { added, removed, identical: !added.length && !removed.length };
}

/**
 * Build a state machine from the log: for each action pattern → before/after ARIA summaries.
 * Returns { transitions: [{ action, beforeElements, afterElements, delta }] }
 */
function buildModel(logPath) {
  const steps = load(logPath);
  const model = [];
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const curr = steps[i];
    if (!prev.aria || !curr.aria) continue;
    model.push({
      step: curr.step,
      action: curr.action,
      before: parseAria(prev.aria),
      after: parseAria(curr.aria),
      delta: diffAria(prev.aria, curr.aria),
      matched: curr.matched,
      expect: curr.expect,
    });
  }
  return model;
}

// ── Surprise analysis ─────────────────────────────────────────────────

/** List all steps where an expectation failed. */
function surprises(logPath) {
  const steps = load(logPath);
  return steps.filter(s => s.expect && !s.matched);
}

/** Summarize the log: total steps, matches, mismatches, unique actions. */
function summarize(logPath) {
  const steps = load(logPath);
  const actions = new Set(steps.map(s => s.action.split(' ')[0]));
  const mismatches = steps.filter(s => s.expect && !s.matched);
  return {
    totalSteps: steps.length,
    matches: steps.filter(s => s.expect && s.matched).length,
    mismatches: mismatches.length,
    noExpect: steps.filter(s => !s.expect).length,
    uniqueActions: [...actions],
    lastAria: steps[steps.length - 1]?.aria || '',
    lastUrl: steps[steps.length - 1]?.url || '',
  };
}

// ── Exports ───────────────────────────────────────────────────────────

module.exports = {
  load, parseAria, find, contains, textContent,
  retrodict, diffAria, buildModel,
  surprises, summarize,
};
