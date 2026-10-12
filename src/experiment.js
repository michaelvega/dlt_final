/**
 * Experiment system — the browser equivalent of Retrodict's python-over-log
 * hypothesis testing. Three tiers:
 *
 *   1. Logged retrodiction: test a hypothesis against recorded ARIA snapshots
 *      in log.txt. Free — no browser actions spent.
 *   2. Duplicate tab experiment: if the log can't discriminate, open a fresh
 *      tab at the same URL, replay logged actions to reach current state,
 *      then probe. Costs browser actions but not real side effects.
 *   3. Live probe: if duplication/replay diverges, run a single live action
 *      with an explicit expect on the main page.
 */
import { parseLog } from './log-writer.js';

/**
 * Test whether a hypothesis (an expected ARIA pattern) is consistent with
 * every recorded ARIA snapshot in the log. Returns { consistent, evidence }.
 *
 * A hypothesis is an object: { description, check(snapshot) => boolean }
 * or a string pattern to search for in ARIA snapshots.
 */
export function retrodict(logPath, hypothesis) {
  const steps = parseLog(logPath);
  const results = [];

  for (const step of steps) {
    if (!step.aria) continue;
    const matches = typeof hypothesis === 'function'
      ? hypothesis(step.aria)
      : step.aria.includes(hypothesis);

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
 * Open a duplicate tab, replay actions from the log to reach the current state,
 * then run experimental actions and return the resulting ARIA snapshots.
 *
 * Returns { success, snapshots, divergedAt } — if replay diverges (a snapshot
 * doesn't match the original log), divergedAt is set and experiments stop.
 */
export async function experimentOnDuplicate(env, logPath, experimentActions) {
  const steps = parseLog(logPath);
  if (!steps.length) return { success: false, reason: 'empty log' };

  let dup;
  try {
    dup = await env.duplicateTab();
  } catch (err) {
    return { success: false, reason: `duplicate tab failed: ${err.message}` };
  }

  try {
    // Replay every logged action on the duplicate
    for (let i = 0; i < steps.length; i++) {
      const logged = steps[i];
      if (!logged.action) continue;

      // Parse the action back into a planned action
      const planned = _parseActionLine(logged.action);
      if (!planned) continue;

      const ariaAfter = await dup.step(planned);

      // Check if the replay matches the original recording
      if (logged.aria && ariaAfter !== logged.aria) {
        await dup.closeTab();
        return {
          success: false,
          divergedAt: i,
          reason: `replay diverged at step ${logged.step}: ARIA snapshot differs from recorded log`,
        };
      }
    }

    // Replay succeeded — now run the experimental actions
    const results = [];
    for (const expAction of experimentActions) {
      const ariaBefore = await dup.snapshot();
      const ariaAfter = await dup.step(expAction);
      results.push({
        action: expAction,
        ariaBefore,
        ariaAfter,
      });
    }

    await dup.closeTab();
    return { success: true, results };
  } catch (err) {
    try { await dup.closeTab(); } catch {}
    return { success: false, reason: err.message };
  }
}

/**
 * Parse a logged action line like "CLICK button 'Compose'" back into
 * a PlannedAction object.
 */
function _parseActionLine(line) {
  const match = line.match(/^(\w+)(?:\s+(.+))?$/);
  if (!match) return null;

  const action = match[1].toUpperCase();
  const rest = match[2] || '';

  if (action === 'CLICK' || action === 'HOVER') {
    return { action, selector: rest || undefined };
  }
  if (action === 'TYPE') {
    // TYPE selector "text"
    const m = rest.match(/^(.+?)\s+"(.*)"$/);
    return m ? { action, selector: m[1], value: m[2] } : { action, selector: rest, value: '' };
  }
  if (action === 'NAVIGATE' || action === 'WAIT' || action === 'PRESS') {
    return { action, value: rest || undefined };
  }
  if (action === 'SCROLL') {
    return { action, value: rest || 'down' };
  }
  return { action };
}

/**
 * Compare two ARIA snapshots and return a structured summary of differences.
 */
export function compareAria(before, after) {
  if (!before || !after) return { identical: before === after, added: [], removed: [] };
  const bLines = new Set(before.split('\n').map(l => l.trim()).filter(Boolean));
  const aLines = new Set(after.split('\n').map(l => l.trim()).filter(Boolean));
  const added = [...aLines].filter(l => !bLines.has(l));
  const removed = [...bLines].filter(l => !aLines.has(l));
  return { identical: !added.length && !removed.length, added, removed };
}
