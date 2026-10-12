/**
 * Extract and validate the [ACTIONS] JSON block from agent output.
 *
 * The agent ends its reply with:
 *   [ACTIONS]
 *   {"plan": [{"action": "CLICK", "selector": "button 'Compose'", "expect": "dialog visible"}], "reasoning": "..."}
 *
 * When the reply contains more than one [ACTIONS] block, the last one wins.
 * PlanParseError messages are written for the model — the runner sends
 * them back verbatim on each parse retry.
 */
const ACTIONS_MARKER = '[ACTIONS]';
const PARSE_RETRY_LIMIT = 3;

// Valid action names the agent can use.
const VALID_ACTIONS = new Set([
  'CLICK', 'TYPE', 'NAVIGATE', 'SCROLL', 'WAIT', 'PRESS', 'HOVER',
  'SCREENSHOT',
]);

export class PlanParseError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'PlanParseError';
  }
}

/**
 * @typedef {{ action: string, selector?: string, value?: string, expect?: string }} PlannedAction
 * @typedef {{ actions: PlannedAction[], reasoning: string, clamped: boolean }} ParsedPlan
 */

/**
 * Parse the final [ACTIONS] block out of an agent reply.
 */
export function parseActions(text, { truncated = false } = {}) {
  const markerAt = text.lastIndexOf(ACTIONS_MARKER);
  if (markerAt < 0) {
    throw new PlanParseError(
      _hint('no [ACTIONS] block found; end your reply with an [ACTIONS] block', truncated)
    );
  }

  let payload = text.slice(markerAt + ACTIONS_MARKER.length).trim();
  // Strip code fences if present
  payload = payload.replace(/^```[a-z]*\n?/m, '').replace(/\n?```\s*$/m, '');

  let data;
  try {
    // Extract the first complete JSON object (tolerate trailing junk)
    const start = payload.indexOf('{');
    if (start < 0) throw new Error();
    data = JSON.parse(payload.slice(start));
  } catch {
    throw new PlanParseError(
      _hint('the [ACTIONS] block must be a JSON object like {"plan": [...], "reasoning": "..."}', truncated)
    );
  }

  if (!data.plan || !Array.isArray(data.plan) || !data.plan.length) {
    throw new PlanParseError('the [ACTIONS] block needs a non-empty "plan" list');
  }

  const actions = data.plan.map((item, i) => _validate(item, i));
  return {
    actions,
    reasoning: typeof data.reasoning === 'string' ? data.reasoning : '',
    clamped: false,
  };
}

function _validate(item, index) {
  if (!item || typeof item !== 'object') {
    throw new PlanParseError(`plan item ${index} must be an object like {"action": "CLICK", "selector": "..."}`);
  }
  const action = (item.action || '').toUpperCase();
  if (!VALID_ACTIONS.has(action)) {
    throw new PlanParseError(
      `plan item ${index}: "${item.action}" is not a valid action. Valid: ${[...VALID_ACTIONS].join(', ')}`
    );
  }
  const planned = { action };
  if (item.selector && typeof item.selector === 'string') planned.selector = item.selector;
  if (item.value && typeof item.value === 'string') planned.value = item.value;
  if (item.expect && typeof item.expect === 'string') planned.expect = item.expect;

  // TYPE requires selector + value
  if (action === 'TYPE') {
    if (!planned.selector) throw new PlanParseError(`plan item ${index}: TYPE requires "selector"`);
    if (!planned.value) throw new PlanParseError(`plan item ${index}: TYPE requires "value"`);
  }
  if (action === 'NAVIGATE') {
    if (!planned.value) throw new PlanParseError(`plan item ${index}: NAVIGATE requires "value" (the URL)`);
  }

  return planned;
}

function _hint(msg, truncated) {
  if (truncated) return `${msg} (your reply was cut off at the output-token limit; reply more concisely)`;
  return msg;
}

export { PARSE_RETRY_LIMIT, VALID_ACTIONS };
