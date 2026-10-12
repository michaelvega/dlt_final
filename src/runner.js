/**
 * Retrodict Browser Runner — the core loop.
 *
 * 1. Agent plans → actions drain → expectations checked.
 * 2. On mismatch: DIAGNOSTICIAN diagnoses root cause → REWRITER writes
 *    to the global TAXONOMY.md (rule-episode couplets).
 * 3. Escalation: Tier 1 after 4 failed plans, Tier 2 after 8.
 * 4. Screenshots forced on every mismatch.
 * 5. 30s inactivity timeout restarts the invocation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeWithTools, invokeSimple, cost } from './llm.js';
import { LogWriter } from './log-writer.js';
import { generateDashboard } from './dashboard.js';
import {
  SYSTEM_PROMPT, initialPrompt, reinvokePrompt, freshSessionPrompt,
  escalationDirective, parseRetryPrompt, REINVOKE_REASONS,
  DIAGNOSTICIAN_PROMPT, REWRITER_PROMPT, COMPLETION_VERIFIER_PROMPT,
  EXPECTATION_CHECKER_PROMPT,
} from './prompts.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const GLOBAL_TAXONOMY = path.join(PROJECT_ROOT, 'TAXONOMY.md');
const TAXONOMY_VERSIONS = path.join(PROJECT_ROOT, 'taxonomy-versions');

// ── Thresholds ────────────────────────────────────────────────────────
const TIER1_FAILED_PLANS = 2;   // escalation tier 1 after 2 failed plans
const TIER2_FAILED_PLANS = 5;   // escalation tier 2 after 5 failed plans
const PARSE_RETRY_LIMIT = 3;
// Only these actions get the agent expectation-check. TYPE/SCROLL/HOVER/WAIT are
// deterministic or passive — Playwright throws if they fail, so checking them is noise.
const CHECKER_ACTIONS = new Set(['CLICK', 'NAVIGATE', 'PRESS']);
// Non-trivial actions feed the screenshot IMAGE to the multimodal agent after each step.
const VISION_ACTIONS = new Set(['CLICK', 'TYPE', 'NAVIGATE', 'PRESS']);
const INVOKE_TIMEOUT_MS = 300_000; // 5 min per invocation (reset on progress)
const INACTIVITY_TIMEOUT_MS = 30_000; // 30s without progress → re-invoke

export class Runner {
  constructor(env, opts) {
    this.env = env;
    this.task = opts.task;
    this.runDir = opts.runDir;
    this.startUrl = opts.startUrl || null;
    this.actionCap = opts.actionCap ?? 500;
    this.costCapUsd = opts.costCapUsd ?? 20;
    this.maxInvocations = opts.maxInvocations ?? 200;
    this.resume = !!opts.resume;

    // Subdirectories for organized output
    const logsDir = path.join(this.runDir, 'logs');
    const mediaDir = path.join(this.runDir, 'media', 'screenshots');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(mediaDir, { recursive: true });

    // Copy loglib into workspace
    const loglibSrc = path.join(__dirname, 'loglib.cjs');
    if (fs.existsSync(loglibSrc)) {
      fs.copyFileSync(loglibSrc, path.join(this.runDir, 'loglib.cjs'));
    }

    // Ensure global taxonomy exists, copy to workspace
    if (!fs.existsSync(GLOBAL_TAXONOMY)) {
      fs.writeFileSync(GLOBAL_TAXONOMY, `# Global Taxonomy — Rule-Episode Couplets

> Each entry is a couplet: one generalizable inductive rule grounded in one specific episode.
> Two tiers: a **Global** section (app-agnostic: navigation, theory, strategy, controls),
> followed by per-app sections (**App: <Name>**) whose rules restart numbering at 1.
> Append only — never delete, modify, or renumber existing rules. Survives all runs.

## Global
> App-agnostic rules: navigation, theory, strategy, controls.

`, 'utf-8');
    }
    fs.copyFileSync(GLOBAL_TAXONOMY, path.join(this.runDir, 'TAXONOMY.md'));

    // Create per-run playbook at top level (agent writes here)
    const playbookPath = path.join(this.runDir, 'playbook.md');
    if (!fs.existsSync(playbookPath)) {
      fs.writeFileSync(playbookPath, `# Playbook — Run Scratch Pad

## Narrative Trace
<!-- Chronological log of what happened, what was tried, and what was learned. -->

## Working Model
<!-- Current understanding of the page: UI elements, mechanics, task state. -->

## Ruled Out
<!-- Hypotheses that were tested and falsified. -->

## Scratch
<!-- Free-form working space: plans, notes, code snippets, analysis. -->
`, 'utf-8');
    }
    this.logsDir = logsDir;
    this.mediaDir = mediaDir;

    this.log = new LogWriter(logsDir);
    this.transcriptPath = path.join(logsDir, 'transcript.jsonl');
    this._playbookPath = playbookPath;
    this._taxonomyPath = path.join(this.runDir, 'TAXONOMY.md');

    this.state = {
      stepNo: 0,
      actionsTaken: 0,
      invocations: 0,
      parseRetries: 0,
      surprises: 0,
      failedPlans: 0,       // count plans with ≥1 mismatch
      consecutiveFails: 0,  // consecutive failed PLANS (resets on success)
      surpriseNote: null,
      completionNote: null,
      lastCheckedExpect: null,
      lastScreenshotPath: null,
      continuationNote: null,
      inputTokens: 0,
      outputTokens: 0,
      contextTokens: 0,
      lastPlannedStep: 0,
      escalationTier: 0,
      escalatedAfterPlans: 0,
      messages: [],
      lastProgressTime: Date.now(),
    };

    this._lastParseError = null;

    if (this.resume) this._restoreFromMetrics();
  }

  /** Restore run counters from metrics.json when resuming an interrupted run. */
  _restoreFromMetrics() {
    try {
      const mPath = path.join(this.runDir, 'metrics.json');
      if (!fs.existsSync(mPath)) return;
      const m = JSON.parse(fs.readFileSync(mPath, 'utf-8'));
      this.state.actionsTaken = m.actions || 0;
      this.state.stepNo = m.actions || 0;
      this.state.failedPlans = m.failed_plans || 0;
      this.state.escalationTier = m.escalation_tier || 0;
      this.state.surprises = m.surprises || 0;
      this.state.invocations = m.invocations || 0;
      this.state.inputTokens = m.input_tokens || 0;
      this.state.outputTokens = m.output_tokens || 0;
      this.state.contextTokens = m.input_tokens || 0;
      console.log('🔁 Restored state from metrics.json (actions=' + this.state.actionsTaken + ', tier=' + this.state.escalationTier + ')');
    } catch (err) {
      console.log('  ⚠️ Resume: could not restore metrics — ' + err.message);
    }
  }

  /** Read the last [URL] from log.txt (used to re-navigate on resume). */
  _lastLogUrl() {
    try {
      const logPath = path.join(this.logsDir, 'log.txt');
      if (!fs.existsSync(logPath)) return null;
      const lines = fs.readFileSync(logPath, 'utf-8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('[URL] ')) return lines[i].slice(6);
      }
    } catch {}
    return null;
  }

  // ── Public API ────────────────────────────────────────────────────

  async run() {
    const started = Date.now();
    let stopReason;

    try {
      let startUrl = this._inferStartUrl();
      let initialReason = 'start';
      if (this.resume) {
        const lastUrl = this._lastLogUrl();
        if (lastUrl) startUrl = lastUrl;
        initialReason = 'resumed';
        console.log('🔁 Resuming run at ' + startUrl);
      }
      await this.env.goto(startUrl);
      if (!this.resume) {
        this.state.actionsTaken++;
        this.state.stepNo = 1;
        const initialShot = await this._forceScreenshot('initial');
        this._logStep('NAVIGATE ' + startUrl, null, true, initialShot);
      }
      this.state.lastProgressTime = Date.now();
      stopReason = await this._loop(initialReason);
    } catch (err) {
      stopReason = `fatal_error: ${err.message}`;
      console.error('💥', err);
    }

    const metrics = this._metrics(stopReason, Date.now() - started);

    fs.writeFileSync(
      path.join(this.runDir, 'metrics.json'),
      JSON.stringify(metrics, null, 2) + '\n', 'utf-8',
    );

    // Post-run taxonomy validation on successful completion
    if (stopReason === 'task_complete') {
      console.log('\n🔬 Running post-run taxonomy validator...');
      await this._validateTaxonomy(metrics.rule_citations || []);
    }

    this._refreshDashboard();
    console.log('\n📊 Dashboard: ' + path.join(this.runDir, 'dashboard.html'));
    return metrics;
  }

  _inferStartUrl() {
    if (this.startUrl) return this.startUrl;
    const t = this.task.toLowerCase();
    if (t.includes('gmail') || t.includes('email') || t.includes('mail.google'))
      return 'https://mail.google.com';
    if (t.includes('calendar')) return 'https://calendar.google.com';
    if (t.includes('drive')) return 'https://drive.google.com';
    return 'https://mail.google.com';
  }

  // ── Main loop ─────────────────────────────────────────────────────

  async _loop(reason) {
    while (true) {
      if (this._costUsd() >= this.costCapUsd) return 'cost_cap';
      if (this.state.actionsTaken >= this.actionCap) return 'action_cap';

      const plan = await this._invoke(reason);
      if (plan && plan.impossible) {
        // Model declared the task impossible — hand off to a fresh continuation
        // with the reason, so a new context keeps trying rather than giving up.
        this.state.messages = [];
        this.state.continuationNote = plan.impossible;
        console.log('  ♻️ Model declared impossible — handing off to a fresh continuation');
        reason = 'impossible_continue';
        continue;
      }
      if (!plan) {
        // Agent failed to emit a valid plan. This is itself a failed plan —
        // count it and keep going so the tier-1/2 escalation fires and forces action.
        this.state.failedPlans++;
        this.state.consecutiveFails++;
        this.state.surprises++;
        console.log(`  ⚠️ No valid plan emitted (${this.state.consecutiveFails} consecutive failures) — escalating, not stopping`);
        reason = 'plan_parse_failed';
        continue;
      }

      reason = await this._drain(plan);
      if (reason === 'task_complete') {
        // Completion gate: verify the claim against real evidence before accepting.
        const verdict = await this._verifyCompletion();
        if (verdict.ok) {
          console.log('  ✅ Completion VERIFIED by verifier');
          return 'task_complete';
        }
        this.state.failedPlans++;
        this.state.consecutiveFails++;
        this.state.surprises++;
        this.state.completionNote = verdict.reason;
        console.log('  🚫 Completion REJECTED — ' + verdict.reason.replace(/\s+/g, ' ').slice(0, 120));
        reason = 'completion_rejected';
        continue;
      }
      if (reason === 'action_cap') return reason;

      // Check inactivity
      if (Date.now() - this.state.lastProgressTime > INACTIVITY_TIMEOUT_MS) {
        console.log('  ⏰ 30s inactivity — forcing re-invoke');
        continue; // re-invoke with same reason
      }
    }
  }

  // ── Invocation ────────────────────────────────────────────────────

  async _invoke(reason) {
    const { user, imagePath } = await this._buildPrompt(reason);

    for (let attempt = 0; attempt <= PARSE_RETRY_LIMIT; attempt++) {
      const callMessages = attempt === 0
        ? (this.state.messages.length === 0
            ? [{ role: 'user', content: _userContent(user, imagePath) }]
            : [...this.state.messages, { role: 'user', content: _userContent(user, imagePath) }])
        : [...this.state.messages, { role: 'user', content: parseRetryPrompt(this._lastParseError || 'invalid plan') }];

      const reply = await invokeWithTools({
        system: SYSTEM_PROMPT,
        messages: callMessages,
        runDir: this.runDir,
        maxTokens: 16384,
      });

      const s = this.state;
      s.invocations++;
      s.inputTokens += reply.usage.input;
      s.outputTokens += reply.usage.output;
      s.contextTokens = reply.usage.input;
      s.lastProgressTime = Date.now();

      s.messages = [
        ...callMessages,
        { role: 'assistant', content: `[Tools:${reply.toolRounds}] ${reply.text?.slice(0, 300) || ''}` },
      ];
      if (s.messages.length > 50) s.messages = s.messages.slice(-40);

      fs.appendFileSync(this.transcriptPath, JSON.stringify({
        invocation: s.invocations,
        prompt: user.slice(0, 500),
        response: reply.text?.slice(0, 500) || '',
        tool_rounds: reply.toolRounds,
        has_plan: !!reply.plan,
        tokens: reply.usage,
      }) + '\n', 'utf-8');

      if (reply.impossible) {
        return { impossible: reply.impossible };
      }

      if (reply.plan && Array.isArray(reply.plan.actions)) {
        if (reply.plan.actions.length === 0) {
          console.log('  🏁 Agent signaled task complete');
          this.log.appendPlan(s.invocations, `${reply.plan.reasoning}\nplan: (task complete)`);
          return { actions: [], reasoning: reply.plan.reasoning || 'Done', complete: true };
        }
        this.log.appendPlan(s.invocations, `${reply.plan.reasoning}\nplan: ${JSON.stringify(reply.plan.actions)}`);
        s.lastPlannedStep = s.stepNo;
        return reply.plan;
      }

      if (attempt < PARSE_RETRY_LIMIT) {
        s.parseRetries++;
        this._lastParseError = 'no valid submit_actions call';
      }
    }
    return null;
  }

  async _buildPrompt(reason) {
    const reasonText = REINVOKE_REASONS[reason] || reason;
    let note = this.state.surpriseNote ? ` (${this.state.surpriseNote})` : '';
    this.state.surpriseNote = null;
    if (reason === 'completion_rejected' && this.state.completionNote) {
      note += '\n\n[COMPLETION REJECTED BY VERIFIER — the task is NOT actually done]\n' + this.state.completionNote;
      this.state.completionNote = null;
    }
    if (reason === 'impossible_continue' && this.state.continuationNote) {
      note += '\n\n[CONTINUATION] The last model that tried thought this task was impossible because:\n' + this.state.continuationNote +
        '\n\nYour job is to FIX it — find a way to actually complete the task.';
      this.state.continuationNote = null;
    }

    // Read current taxonomy and playbook to inject
    const taxonomySnippet = this._readSnippet(GLOBAL_TAXONOMY);
    const playbookSnippet = this._readSnippet(this._playbookPath);

    let userPrompt;
    if (this.state.invocations === 0) {
      const firstDom = this.state.stepNo <= 1 ? await this.env.domSummary() : '';
      userPrompt = initialPrompt(this.task, this.env.url(), taxonomySnippet);
    } else if (this.state.contextTokens > 150_000) {
      userPrompt = freshSessionPrompt(this.task, this.state.stepNo, reasonText + note, taxonomySnippet, playbookSnippet);
    } else {
      userPrompt = reinvokePrompt(reasonText + note, this.state.lastPlannedStep + 1, this.state.stepNo, taxonomySnippet, playbookSnippet);
    }

    const escalation = this._escalationDirective();
    userPrompt += escalation;

    // Pass the latest screenshot path so _invoke can feed the image itself.
    const imagePath = this.state.lastScreenshotPath;
    this.state.lastScreenshotPath = null;

    const messages = this.state.messages.length > 0
      ? [...this.state.messages, { role: 'user', content: userPrompt }]
      : [{ role: 'user', content: userPrompt }];

    return { user: userPrompt, messages, escalation: !!escalation, imagePath };
  }

  _readSnippet(filePath) {
    try {
      if (!fs.existsSync(filePath)) return '';
      const content = fs.readFileSync(filePath, 'utf-8');
      // ~100k tokens ≈ 400KB. Past that, don't paste the whole thing — defer to rlm_query.
      const MAX_CHARS = 400_000;
      if (content.length > MAX_CHARS) {
        const approxTokens = Math.round(content.length / 4 / 1000);
        return '[file ' + path.basename(filePath) + ' is ~' + approxTokens + 'k tokens — TOO LONG to inline. ' +
          'Use the rlm_query tool to inspect it with a focused question (e.g. "what rules apply to this task?").]';
      }
      return content;
    } catch { return ''; }
  }

  // ── Escalation (corrected: counts FAILED PLANS, not actions) ─────

  _escalationDirective() {
    const s = this.state;
    if (s.escalationTier === 0 && s.consecutiveFails >= TIER1_FAILED_PLANS) {
      s.escalationTier = s.consecutiveFails >= TIER2_FAILED_PLANS ? 2 : 1;
      s.escalatedAfterPlans = s.consecutiveFails;
      console.log(`  🔺 Escalation tier ${s.escalationTier} — ${s.consecutiveFails} consecutive failed plans`);
    } else if (s.escalationTier === 1 && s.consecutiveFails >= TIER2_FAILED_PLANS) {
      s.escalationTier = 2;
      console.log(`  🔺🔺 Escalation tier 2 — ${s.consecutiveFails} consecutive failed plans`);
    }
    if (s.escalationTier === 0) return '';
    return '\n\n' + escalationDirective(s.escalationTier, s.failedPlans, s.consecutiveFails, s.escalationTier === 2);
  }

  // ── Queue drain ───────────────────────────────────────────────────

  async _drain(plan) {
    if (plan.complete) return 'task_complete';
    const queue = [...plan.actions];
    this.state.lastCheckedExpect = null; // reset dedup per plan

    while (queue.length) {
      if (this.state.actionsTaken >= this.actionCap) return 'action_cap';
      const planned = queue.shift();
      const outcome = await this._step(planned);

      if (outcome === 'prediction_mismatch') {
        // Count the failed plan NOW — the escalation ladder keys off this.
        this.state.failedPlans++;
        this.state.consecutiveFails++;
        // Run diagnostician + rewriter on this failure
        await this._runDiagnostician(planned);
        return 'prediction_mismatch'; // discard rest of plan, re-invoke with escalation
      }
    }

    // Plan drained cleanly — reset the consecutive-failure streak
    this.state.consecutiveFails = 0;
    return 'queue_empty';
  }

  // ── Single step ───────────────────────────────────────────────────

  async _step(planned) {
    const actionLabel = _renderAction(planned);

    // Execute
    try {
      await this.env.step(planned);
    } catch (err) {
      this.state.surprises++;
      this.state.surpriseNote = `action failed: ${err.message}`;
      this.state.actionsTaken++;
      this.state.stepNo++;
      const ssPath = await this._forceScreenshot('error');
      this._logStep(actionLabel, planned.expect || null, false, ssPath);
      this.state.lastProgressTime = Date.now();
      this._refreshDashboard();
      return 'prediction_mismatch';
    }

    this.state.actionsTaken++;
    this.state.stepNo++;
    this.state.lastProgressTime = Date.now();

    // Wait for page to settle
    await new Promise(r => setTimeout(r, 1000));

    // Screenshot after EVERY action
    const screenshotPath = await this._forceScreenshot('step');

    // Feed the screenshot IMAGE to the multimodal agent after non-trivial actions,
    // so it can actually see cell values and visual state the DOM/canvas hides.
    if (VISION_ACTIONS.has(planned.action) && screenshotPath) {
      this.state.lastScreenshotPath = screenshotPath;
    }

    // Expectation checked by a skeptical checker agent against the real page state.
    // Skip trivial (TYPE/SCROLL/HOVER/WAIT) and duplicate expectations to cut cost.
    const expect = planned.expect;
    const shouldCheck = expect &&
      CHECKER_ACTIONS.has(planned.action) &&
      expect !== this.state.lastCheckedExpect;

    let matched = true;
    let failReason = '';
    if (shouldCheck) {
      const res = await this._checkExpectationAgent(planned, actionLabel);
      matched = res.ok;
      failReason = res.reason;
      this.state.lastCheckedExpect = expect;
    }

    if (!matched) {
      this.state.surprises++;
      this.state.surpriseNote = `after ${planned.action}: expected "${expect?.slice(0, 80)}"` +
        (failReason ? ` — checker said: ${failReason.replace(/\s+/g, ' ').slice(0, 200)}` : '');
    }

    this._logStep(actionLabel, planned.expect || null, matched, screenshotPath);
    this._refreshDashboard();

    const icon = matched ? '✅' : '❌';
    const expectPreview = planned.expect ? ` (expect: "${planned.expect.slice(0, 60)}")` : '';
    console.log(`  ${icon} [STEP ${this.state.stepNo}] ${actionLabel}${expectPreview}${!matched ? ' ← MISMATCH' : ''}`);

    return matched ? null : 'prediction_mismatch';
  }

  _checkExpectation(expected, ariaSnapshot) {
    if (!expected) return true;
    if (!ariaSnapshot) return false;
    return ariaSnapshot.includes(expected);
  }

  /**
   * Judge whether a step's expectation passed, using a skeptical checker agent
   * against the real page state (URL, title, text, interactive elements).
   * Returns { ok, reason }. Pass by default; only FAIL flips to a mismatch. On
   * checker error, returns { ok: true } to avoid a false-mismatch cascade (the
   * completion verifier remains the final backstop).
   */
  async _checkExpectationAgent(planned, actionLabel) {
    try {
      // Deterministic URL check first: if the expectation names a URL/path/host,
      // compare it against the actual location.href exactly — no LLM needed.
      if (_looksLikeUrl(planned.expect)) {
        const url = this.env.url();
        if (!url.includes(planned.expect)) {
          return { ok: false, reason: 'FAIL: page URL did not change — expected "' + planned.expect + '" but URL is "' + url + '"' };
        }
        return { ok: true, reason: '' };
      }

      const snapshot = await this._pageSnapshot();
      const prompt = EXPECTATION_CHECKER_PROMPT
        .replace('{TASK}', this.task)
        .replace('{ACTION}', actionLabel)
        .replace('{EXPECT}', planned.expect || '(none)')
        .replace('{SNAPSHOT}', snapshot);
      const reply = await invokeSimple({
        system: 'You are a skeptical expectation checker. Judge whether the expected outcome actually happened.',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 256,
      });
      this.state.inputTokens += reply.usage.input;
      this.state.outputTokens += reply.usage.output;
      const raw = reply.text || '';
      const text = _stripThink(raw);
      if (/^FAIL/.test(text)) return { ok: false, reason: text };
      // MiniMax may bury a FAIL inside <think> — recover it.
      if (/FAIL/i.test(raw) && !/\bPASS\b/i.test(raw)) {
        const f = raw.match(/FAIL[:：]?\s*(.{0,200})/i);
        return { ok: false, reason: f ? ('FAIL: ' + f[1].trim()) : 'FAIL' };
      }
      return { ok: true, reason: '' };
    } catch (err) {
      return { ok: true, reason: '' };
    }
  }

  // ── Completion verification ────────────────────────────────────────

  /** Capture the actual page state (URL, title, visible text, interactive elements). */
  async _pageSnapshot() {
    let url = this.env.url();
    let title = '';
    let text = '';
    let summary = '';
    try {
      const page = globalThis.__retrodict_page;
      if (page && !page.isClosed()) {
        const s = await page.evaluate(() => ({
          title: document.title || '',
          text: (document.body?.innerText || '').slice(0, 3000),
        }));
        title = s.title || '';
        text = s.text || '';
      }
      summary = await this.env.domSummary();
    } catch {}
    return 'URL: ' + url + '\nTitle: ' + title +
      '\n\nVisible text (first 3000 chars):\n' + (text || '(none)') +
      '\n\nInteractive elements:\n' + (summary || '(none)');
  }

  /**
   * Run the completion verifier: a skeptical sub-agent that checks whether the
   * task is actually achieved against real page state + log evidence. Returns
   * { ok, reason }. Defaults to REJECT on any ambiguity or error.
   */
  async _verifyCompletion() {
    try {
      const snapshot = await this._pageSnapshot();
      const logPath = path.join(this.logsDir, 'log.txt');
      const logFull = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf-8') : '(no log)';
      const playbook = fs.existsSync(this._playbookPath)
        ? fs.readFileSync(this._playbookPath, 'utf-8')
        : '(no playbook)';

      const prompt = COMPLETION_VERIFIER_PROMPT
        .replace('{TASK}', this.task)
        .replace('{SNAPSHOT}', snapshot)
        .replace('{LOG}', logFull)
        .replace('{PLAYBOOK}', playbook);

      const reply = await invokeSimple({
        system: 'You are a skeptical completion verifier. Never accept an unverified completion claim.',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 512,
      });
      this.state.inputTokens += reply.usage.input;
      this.state.outputTokens += reply.usage.output;

      const raw = reply.text || '';
      const text = _stripThink(raw);
      if (text.startsWith('INCOMPLETE')) return { ok: false, reason: text };
      if (text.startsWith('COMPLETE')) return { ok: true, reason: text };
      // MiniMax may bury the verdict inside <think> or omit the prefix entirely.
      const inc = raw.match(/INCOMPLETE[:：]?\s*(.{0,300})/i);
      if (inc) return { ok: false, reason: 'INCOMPLETE: ' + inc[1].trim() };
      if (/\bCOMPLETE\b/i.test(raw) && !/INCOMPLETE/i.test(raw)) return { ok: true, reason: 'COMPLETE' };
      return { ok: false, reason: 'verifier gave no clear verdict' };
    } catch (err) {
      // Conservative: on verifier failure, reject rather than accept a lie.
      return { ok: false, reason: 'verifier error: ' + (err.message || err) };
    }
  }

  // ── Diagnostician + Rewriter ──────────────────────────────────────

  async _runDiagnostician(failedAction) {
    console.log('  🔍 Diagnostician analyzing failure...');
    try {
      // Gather context
      const logPath = path.join(this.logsDir, "log.txt");
      const logTail = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf-8').split('\n').slice(-80).join('\n')
        : '(no log)';

      const diagPrompt = DIAGNOSTICIAN_PROMPT
        .replace('{ACTION}', _renderAction(failedAction))
        .replace('{EXPECT}', failedAction.expect || '(none)')
        .replace('{LAST_ARIA}', '(use browser_eval to inspect the page)')
        .replace('{LOG_TAIL}', logTail);

      const diagReply = await invokeSimple({
        system: 'You are a precise technical diagnostician. Reply with exactly one line: DIAGNOSIS: <root cause>',
        messages: [{ role: 'user', content: diagPrompt }],
        maxTokens: 512,
      });

      const diagnosis = _stripThink(diagReply.text) || 'DIAGNOSIS: unknown failure mode';

      // Track tokens
      this.state.inputTokens += diagReply.usage.input;
      this.state.outputTokens += diagReply.usage.output;

      console.log(`  🩺 ${diagnosis.slice(0, 120)}`);

      // Now the rewriter writes to global TAXONOMY.md
      await this._runRewriter(diagnosis, failedAction);
    } catch (err) {
      console.log(`  ⚠️ Diagnostician failed: ${err.message}`);
    }
  }

  async _runRewriter(diagnosis, failedAction) {
    console.log('  📝 Rewriter updating both playbook + global taxonomy...');
    try {
      const playbookPath = this._playbookPath;
      const existingPlaybook = fs.existsSync(playbookPath)
        ? fs.readFileSync(playbookPath, 'utf-8')
        : '# Playbook\n';
      const existingTaxonomy = fs.existsSync(GLOBAL_TAXONOMY)
        ? fs.readFileSync(GLOBAL_TAXONOMY, 'utf-8')
        : '# Global Taxonomy\n';

      const rewritePrompt = REWRITER_PROMPT
        .replace('{DIAGNOSIS}', diagnosis)
        .replace('{ACTION}', _renderAction(failedAction))
        .replace('{EXPECT}', failedAction.expect || '(none)')
        .replace('{TASK}', this.task)
        .replace('{EXISTING_PLAYBOOK}', existingPlaybook)
        .replace('{EXISTING_TAXONOMY}', existingTaxonomy);

      const rewriteReply = await invokeSimple({
        system: 'You update both the per-run playbook and global taxonomy. Output a JSON object with "playbook" and "taxonomy" keys.',
        messages: [{ role: 'user', content: rewritePrompt }],
        maxTokens: 3072,
      });

      this.state.inputTokens += rewriteReply.usage.input;
      this.state.outputTokens += rewriteReply.usage.output;

      // Parse the JSON response { playbook: "...", taxonomy: "..." }
      const text = _stripThink(rewriteReply.text);
      let playbookUpdated = false;
      let taxonomyUpdated = false;

      // Try JSON parse first
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const result = JSON.parse(jsonMatch[0]);
          if (result.playbook && result.playbook.length > 20 && result.playbook.includes('## Narrative')) {
            fs.writeFileSync(playbookPath, result.playbook, 'utf-8');
            playbookUpdated = true;
          }
          if (result.taxonomy && result.taxonomy !== 'NONE' && result.taxonomy.includes('### Rule')) {
            const section = result.section ? String(result.section).trim() : 'global';
            const updated = _insertTaxonomyRule(existingTaxonomy, result.taxonomy, section);
            if (updated) {
              _saveTaxonomyVersion(GLOBAL_TAXONOMY, TAXONOMY_VERSIONS);
              fs.writeFileSync(GLOBAL_TAXONOMY, updated, 'utf-8');
              fs.copyFileSync(GLOBAL_TAXONOMY, path.join(this.runDir, 'TAXONOMY.md'));
              taxonomyUpdated = true;
            }
          }
        } catch {}
      }

      // Fallback: if JSON failed or playbook empty, write the raw text as playbook
      if (!playbookUpdated && text.length > 30) {
        // Try to extract playbook content — look for "## Narrative Trace" marker
        const narrIdx = text.indexOf('## Narrative Trace');
        const taxIdx = text.indexOf('"taxonomy"');
        if (narrIdx >= 0) {
          const playbookContent = taxIdx > narrIdx ? text.slice(narrIdx, taxIdx).trim() : text.slice(narrIdx).trim();
          fs.writeFileSync(playbookPath, playbookContent, 'utf-8');
          playbookUpdated = true;
        } else {
          // Just write it all as playbook
          fs.writeFileSync(playbookPath, text, 'utf-8');
          playbookUpdated = true;
        }
      }

      if (playbookUpdated) console.log('  📖 Per-run playbook updated (' + (fs.readFileSync(playbookPath, 'utf-8').length) + ' chars)');
      if (taxonomyUpdated) console.log('  🌐 Global taxonomy updated');
    } catch (err) {
      console.log('  ⚠️ Rewriter failed: ' + err.message);
    }
  }

  // ── Screenshots ────────────────────────────────────────────────────

  async _forceScreenshot(tag) {
    try {
      const buf = await this.env.screenshot();
      if (buf) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -1);
        const filename = `${ts}__step-${this.state.stepNo}__${tag}.png`;
        const filepath = path.join(this.mediaDir, filename);
        fs.writeFileSync(filepath, buf);
        return filepath;
      }
    } catch {}
    return null;
  }

  // ── Logging ────────────────────────────────────────────────────────

  _logStep(action, expect, matched, screenshotPath = null) {
    this.log.appendStep({
      step: this.state.stepNo,
      action,
      url: this.env.url(),
      expect,
      matched,
      screenshotPath,
    });
  }

  // ── Dashboard ──────────────────────────────────────────────────────

  _refreshDashboard() {
    try {
      generateDashboard(this.runDir, {
        task: this.task,
        stepNo: this.state.stepNo,
        actionsTaken: this.state.actionsTaken,
        surprises: this.state.surprises,
        invocations: this.state.invocations,
        escalationTier: this.state.escalationTier,
        failedPlans: this.state.failedPlans,
        consecutiveFails: this.state.consecutiveFails,
      });
    } catch {}
  }

  // ── Accounting ─────────────────────────────────────────────────────

  _costUsd() {
    return cost({ input: this.state.inputTokens, output: this.state.outputTokens });
  }

  _metrics(stopReason, wallSeconds) {
    return {
      task: this.task,
      stop_reason: stopReason,
      actions: this.state.actionsTaken,
      invocations: this.state.invocations,
      parse_retries: this.state.parseRetries,
      surprises: this.state.surprises,
      failed_plans: this.state.failedPlans,
      escalation_tier: this.state.escalationTier,
      input_tokens: this.state.inputTokens,
      output_tokens: this.state.outputTokens,
      cost_usd: Math.round(this._costUsd() * 10000) / 10000,
      wall_seconds: Math.round(wallSeconds / 100) / 10,
      rule_citations: _countCitations(path.join(this.logsDir, "transcript.jsonl")),
    };
  }

  // ── Post-run taxonomy validation ───────────────────────────────────

  async _validateTaxonomy(citations) {
    try {
      const taxonomy = fs.readFileSync(GLOBAL_TAXONOMY, 'utf-8');
      const log = fs.readFileSync(path.join(this.logsDir, "log.txt"), 'utf-8');
      const transcript = fs.readFileSync(path.join(this.logsDir, "transcript.jsonl"), 'utf-8');

      // Parse rules from taxonomy, tracking which section each belongs to
      const rules = _parseTaxonomySections(taxonomy);
      if (!rules.length) { console.log('  No rules to validate'); return; }

      console.log('  Validating ' + rules.length + ' rules across sub-agents...');

      // Fan out: each sub-agent checks ~3 rules
      const BATCH = 3;
      const batches = [];
      for (let i = 0; i < rules.length; i += BATCH) {
        batches.push(rules.slice(i, i + BATCH));
      }

      const results = [];
      for (const batch of batches) {
        const rulesText = batch.map(r => '[' + r.section + '] ' + r.block).join('\n\n');
        const citeInfo = batch.map(r => {
          const c = citations.filter(ci => ci.rule === r.number);
          return r.section + ' Rule ' + r.number + ': cited ' + c.length + ' times' +
            (c.length > 0 ? ' (failures during citation period: ' + c.filter(ci => ci.matched === false).length + ')' : '');
        }).join('\n');

        const prompt = 'You are a taxonomy validator. Given a completed browser automation run, evaluate whether each rule is CORRECT or MISLEADING.\n\n' +
          'CITATION DATA (how often each rule was used during the run):\n' + citeInfo + '\n\n' +
          'RULES TO EVALUATE:\n' + rulesText + '\n\n' +
          'RUN LOG (full):\n' + log + '\n\n' +
          'TRANSCRIPT (full):\n' + transcript + '\n\n' +
          'For each rule, reply with EXACTLY (echo the SECTION + number as shown):\n' +
          'SECTION RULE N: CORRECT | MISLEADING\n' +
          'Reason: <one sentence why, citing evidence from the run>\n' +
          'Suggested update (if MISLEADING): <revised rule text>';

        const reply = await invokeSimple({
          system: 'You are a precise taxonomy validator. Reply with one verdict per rule.',
          messages: [{ role: 'user', content: prompt }],
          maxTokens: 2048,
        });

        this.state.inputTokens += reply.usage.input;
        this.state.outputTokens += reply.usage.output;
        results.push(reply.text || '');
      }

      // Parse verdicts and update taxonomy
      const verdicts = results.join('\n');
      console.log('  Verdicts:\n' + verdicts.split('\n').filter(l => /RULE/i.test(l) && /CORRECT|MISLEADING/.test(l)).map(l => '    ' + l).join('\n'));

      // If any rule is MISLEADING, rewrite the taxonomy
      // Cap: max 3 rule changes unless run had 15+ actions
      const misleadingCount = (verdicts.match(/MISLEADING/g) || []).length;
      const maxEdits = this.state.actionsTaken >= 15 ? Infinity : 3;
      const shouldRewrite = misleadingCount > 0 && misleadingCount <= maxEdits;

      if (shouldRewrite) {
        const rewritePrompt = 'You are the master taxonomy rewriter. Surgical edits only — max ' + maxEdits + ' rule changes (run had ' + this.state.actionsTaken + ' actions).\n\n' +
          'CURRENT TAXONOMY:\n' + taxonomy + '\n\n' +
          'VALIDATION VERDICTS:\n' + verdicts + '\n\n' +
          'RUN LOG (evidence):\n' + log + '\n\n' +
          'INSTRUCTIONS:\n' +
          '1. Keep all CORRECT rules exactly as-is.\n' +
          '2. For each MISLEADING rule, rewrite it based on the suggested update and run evidence.\n' +
          '3. PRESERVE THE SECTION STRUCTURE: a "## Global" section holds app-agnostic rules (navigation, theory, strategy, controls); each app has its own "## App: <Name>" section. Rules use "### Rule N" and restart numbering at 1 within each section.\n' +
          '4. Classify each rule by scope: if it is tied to one app\'s DOM/selectors/workflow, keep it in (or move it to) that app\'s section; if it is app-agnostic, keep it in Global. When an app has no section yet, create "## App: <Name>".\n' +
          '5. Keep the exact top header: "# Global Taxonomy — Rule-Episode Couplets"\n' +
          '6. Rules must remain generalizable rule-episode couplets.\n' +
          '7. Output the COMPLETE updated taxonomy — nothing else.';

        const rewriteReply = await invokeSimple({
          system: 'You are a master taxonomy rewriter. Output ONLY the complete updated TAXONOMY.md.',
          messages: [{ role: 'user', content: rewritePrompt }],
          maxTokens: 8192,
        });

        this.state.inputTokens += rewriteReply.usage.input;
        this.state.outputTokens += rewriteReply.usage.output;

        const updated = rewriteReply.text?.trim();
        if (updated && updated.length > 50 && updated.includes('### Rule')) {
          _saveTaxonomyVersion(GLOBAL_TAXONOMY, TAXONOMY_VERSIONS);
          fs.writeFileSync(GLOBAL_TAXONOMY, updated, 'utf-8');
          fs.copyFileSync(GLOBAL_TAXONOMY, path.join(this.runDir, 'TAXONOMY.md'));
          console.log('  🌐 Taxonomy rewritten after validation (' + updated.length + ' chars)');
        }
      } else {
        console.log('  ✅ All ' + rules.length + ' rules validated as CORRECT');
      }
    } catch (err) {
      console.log('  ⚠️ Taxonomy validation failed: ' + err.message);
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────

function _saveTaxonomyVersion(taxonomyPath, versionsDir) {
  try {
    fs.mkdirSync(versionsDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -1);
    const dest = path.join(versionsDir, 'TAXONOMY-' + ts + '.md');
    fs.copyFileSync(taxonomyPath, dest);
    // Keep last 50 versions, remove older
    const files = fs.readdirSync(versionsDir).filter(f => f.endsWith('.md')).sort();
    if (files.length > 50) {
      for (const old of files.slice(0, files.length - 50)) {
        fs.unlinkSync(path.join(versionsDir, old));
      }
    }
  } catch {}
}

/**
 * Insert a rewriter-emitted rule into the correct section of the taxonomy.
 * `section` is "global" or an app name (e.g. "gmail"). The rule is placed at
 * the end of that section (creating the section if it doesn't exist) and
 * renumbered to the section-local next number. Returns the full updated file
 * content, or null if the text has no usable rule. Append-only — never
 * rewrites existing rules.
 */
function _insertTaxonomyRule(existingTaxonomy, ruleText, section) {
  try {
    // Drop any full-file header the model might have echoed back.
    let body = ruleText.replace(/# Global Taxonomy[^\n]*/g, '').trim();
    if (!body.includes('### Rule')) return null;

    // Resolve the target section header (case-insensitive match on app name).
    const isGlobal = !section || String(section).toLowerCase() === 'global';
    let sectionHeader;
    if (isGlobal) {
      sectionHeader = '## Global';
    } else {
      const appName = String(section).trim();
      const existing = [...existingTaxonomy.matchAll(/^## App: (.+)$/gm)].map(m => m[1].trim())
        .find(n => n.toLowerCase() === appName.toLowerCase());
      sectionHeader = '## App: ' + (existing || (appName.charAt(0).toUpperCase() + appName.slice(1)));
    }

    // Re-number whatever "### Rule N" (or a wrong number) the model wrote to the section-local next.
    const next = _nextRuleNumberInSection(existingTaxonomy, sectionHeader);
    body = body.replace(/### Rule\s+(?:\d+|N)\b/g, `### Rule ${next}`);

    const insertBlock = '\n' + body + '\n';
    const secIdx = existingTaxonomy.indexOf(sectionHeader);

    // Section doesn't exist yet — append a new section at end of file.
    if (secIdx === -1) {
      const tail = existingTaxonomy.endsWith('\n') ? '\n' : '\n\n';
      return existingTaxonomy + tail + sectionHeader + '\n' + insertBlock;
    }

    // Insert at the end of the section (just before the next "## " header).
    const afterSec = existingTaxonomy.slice(secIdx + sectionHeader.length);
    const nextSecIdx = afterSec.search(/\n## /);
    if (nextSecIdx === -1) {
      const tail = existingTaxonomy.endsWith('\n') ? '' : '\n';
      return existingTaxonomy + tail + insertBlock;
    }
    const insertAt = secIdx + sectionHeader.length + nextSecIdx;
    return existingTaxonomy.slice(0, insertAt) + insertBlock + existingTaxonomy.slice(insertAt);
  } catch {
    return null;
  }
}

/** Highest rule number within a given section, +1 (or 1 if empty/absent). */
function _nextRuleNumberInSection(taxonomy, sectionHeader) {
  const secIdx = taxonomy.indexOf(sectionHeader);
  if (secIdx === -1) return 1;
  const afterSec = taxonomy.slice(secIdx + sectionHeader.length);
  const nextSecIdx = afterSec.search(/\n## /);
  const sectionBody = nextSecIdx === -1 ? afterSec : afterSec.slice(0, nextSecIdx);
  const nums = [...sectionBody.matchAll(/### Rule\s+(\d+)/g)].map(m => parseInt(m[1]));
  return nums.length ? Math.max(...nums) + 1 : 1;
}

/**
 * Parse the sectioned taxonomy into [{ section, number, title, block }].
 * section is the header text ("Global" or "App: <Name>").
 */
function _parseTaxonomySections(taxonomy) {
  const rules = [];
  const lines = taxonomy.split('\n');
  let currentSection = 'Global';
  let i = 0;
  while (i < lines.length) {
    const secMatch = lines[i].match(/^## (Global|App: .+)/);
    if (secMatch) { currentSection = secMatch[1]; i++; continue; }
    const ruleMatch = lines[i].match(/^### Rule (\d+):(.*)$/);
    if (ruleMatch) {
      let j = i + 1;
      const blockLines = [lines[i]];
      while (j < lines.length && !/^### Rule \d+:/.test(lines[j]) && !/^## /.test(lines[j])) {
        blockLines.push(lines[j]);
        j++;
      }
      rules.push({ section: currentSection, number: parseInt(ruleMatch[1]), title: ruleMatch[2].trim(), block: blockLines.join('\n') });
      i = j;
      continue;
    }
    i++;
  }
  return rules;
}

/** Count how many times each taxonomy rule was cited in the transcript. */
function _countCitations(transcriptPath) {
  try {
    const text = fs.readFileSync(transcriptPath, 'utf-8');
    const citations = [];
    // Match "Rule N" or "Rule N:" mentions in agent responses
    const ruleRefs = text.matchAll(/Rule\s+(\d+)/gi);
    for (const m of ruleRefs) {
      const num = parseInt(m[1]);
      // Determine if this citation was during a failure or success
      const contextStart = Math.max(0, m.index - 200);
      const context = text.slice(contextStart, m.index + 200);
      const matched = !/mismatch|failed|error|wrong/i.test(context);
      citations.push({ rule: num, matched });
    }
    return citations;
  } catch { return []; }
}

/**
 * Build a user message content value. If a screenshot path is present, return
 * a multimodal content array (image + text) so MiniMax M3 can see the page.
 * Otherwise return the plain text.
 */
/** Strip MiniMax M3's `<think>…</think>` reasoning prefix so the real answer parses cleanly.
 *  If the whole answer was inside the think block (nothing after), fall back to the think content. */
function _stripThink(text) {
  if (!text) return '';
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (cleaned) return cleaned;
  const thinks = [...text.matchAll(/<think>([\s\S]*?)<\/think>/gi)];
  if (thinks.length) return thinks[thinks.length - 1][1].trim();
  return text.trim();
}

/** True if the expectation string looks like a URL, host, or path fragment. */
function _looksLikeUrl(s) {
  if (!s) return false;
  return /\/|\.(com|org|io|net)\b|http|www\./i.test(s);
}

function _userContent(text, imagePath) {
  if (!imagePath || !fs.existsSync(imagePath)) return text;
  try {
    const b64 = fs.readFileSync(imagePath).toString('base64');
    return [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } },
      { type: 'text', text },
    ];
  } catch {
    return text;
  }
}

function _renderAction(planned) {
  const { action, selector, value } = planned;
  if (action === 'TYPE') return `TYPE ${selector} "${value}"`;
  if (action === 'NAVIGATE') return `NAVIGATE ${value}`;
  if (action === 'CLICK' || action === 'HOVER') return `${action} ${selector || ''}`;
  if (action === 'WAIT') return `WAIT ${value || '1000'}ms`;
  if (action === 'PRESS') return `PRESS ${value || ''}`;
  if (action === 'SCROLL') return `SCROLL ${value || 'down'}`;
  return action;
}
