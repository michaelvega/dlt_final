/**
 * DeepSeek API client with native tool-use loop.
 * DeepSeek uses an OpenAI-compatible API; we use the openai SDK pointed
 * at https://api.deepseek.com.
 *
 * The agent can call tools (read_file, write_file, edit_file, search_files,
 * run_js) and ends by calling submit_actions with the action plan.
 */
import OpenAI from 'openai';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { config } from 'dotenv';
import { describeImage } from './vision.js';

// Load .env from project root and parent (dreambox/)
config({ path: path.resolve(import.meta.dirname, '..', '..', '.env'), quiet: true });
config({ path: path.resolve(import.meta.dirname, '..', '.env'), quiet: true });

const MINIMAX_KEY = process.env.MINIMAX_API_KEY || '';
const MODEL = process.env.RETRODICT_MODEL || 'minimax-m3'; // multimodal — can see screenshots
const MAX_TOOL_ROUNDS = 32;

let _client = null;
function getClient() {
  if (!MINIMAX_KEY) {
    throw new Error(
      'MINIMAX_API_KEY is not set — the browser agent needs it. Copy ~/Documents/dreambox/.env into ~/Documents/dreambox2/.env (or `export MINIMAX_API_KEY=…`) and restart.'
    );
  }
  if (!_client) {
    _client = new OpenAI({
      apiKey: MINIMAX_KEY,
      baseURL: 'https://api.minimax.io/v1',
    });
  }
  return _client;
}

// ── Tool definitions ──────────────────────────────────────────────────

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the run directory (log.txt, playbook.md, TAXONOMY.md).',
      parameters: {
        type: 'object',
        properties: {
          filepath: { type: 'string', description: 'Path relative to run dir' },
          offset: { type: 'integer', description: 'Line to start from (optional)' },
          limit: { type: 'integer', description: 'Max lines (optional, default 200)' },
        },
        required: ['filepath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file. Use for playbook.md compaction.',
      parameters: {
        type: 'object',
        properties: {
          filepath: { type: 'string', description: 'Path relative to run dir' },
          content: { type: 'string', description: 'Full file contents' },
        },
        required: ['filepath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace a string in a file. Cheap incremental updates to playbook.md.',
      parameters: {
        type: 'object',
        properties: {
          filepath: { type: 'string', description: 'Path relative to run dir' },
          old_string: { type: 'string', description: 'Exact text to replace' },
          new_string: { type: 'string', description: 'Replacement text' },
        },
        required: ['filepath', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search the run directory. Use to find [STEP or [MATCH markers in log.txt.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Text or regex pattern' },
          filepath: { type: 'string', description: 'File to search (default: log.txt)' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browser_eval',
      description: 'Execute JavaScript directly inside the browser page via page.evaluate(). This is your PRIMARY perception tool — it sees the REAL DOM, not the lying ARIA tree. Use it to: (1) find visible buttons/inputs with querySelectorAll, (2) read element attributes like gh/data-tooltip/aria-label, (3) click elements programmatically, (4) read text content. Gmail uses gh attributes: gh="cm"=Compose, gh="ts"=Send. Always prefer browser_eval over any other perception method.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'JavaScript to run in the browser page. Use document.querySelector/querySelectorAll. Return JSON.stringify() for structured data. You can call element.click() directly!' },
        },
        required: ['code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'describe_screenshot',
      description: 'Describe the most recent screenshot using a vision model (MiniMax M3). Use when you need to visually understand the page beyond the ARIA snapshot — e.g. to read text in images, identify visual state, or debug a layout issue.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What to ask about the screenshot. Be specific.' },
          step: { type: 'integer', description: 'Which step number screenshot to read (defaults to latest)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: 'Ask the human a question and wait for their answer. Use when you are stuck, need clarification, encounter a login page, or must confirm a destructive action. This pauses execution until the human responds — use sparingly.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The question to ask the human. Be specific and concise.' },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rlm_query',
      description: 'Delegate reading/understanding of a long file to a recursive Claude Code sub-agent (RLM). Use when a file (taxonomy, log, transcript, or any document) is ~100,000 tokens or larger — too long to read directly (read_file truncates). The sub-agent reads it recursively (slicing with bash or delegating to deeper sub-agents) and returns an answer. Never truncate a long file yourself; use this instead.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'What to understand/extract from the file' },
          filepath: { type: 'string', description: 'Path to the long file (relative to run dir, or absolute)' },
          max_depth: { type: 'integer', description: 'Max recursion depth (default 2)' },
        },
        required: ['question', 'filepath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'declare_impossible',
      description: 'Declare the task impossible with a detailed reason. Use ONLY when you have exhausted hypotheses and genuinely cannot proceed. Write the reason from the big-picture view of your logs — what you tried, why it failed, what is structurally blocking you.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Detailed reason why the task is impossible' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_actions',
      description: 'Submit your action plan for execution. Call this ONCE per turn. The plan drains one action per step — you are re-invoked when it exhausts or an expectation fails. Submit an EMPTY plan array to signal the task is complete.',
      parameters: {
        type: 'object',
        properties: {
          reasoning: { type: 'string', description: 'One sentence explaining the plan' },
          plan: {
            type: 'array',
            description: 'Ordered list of browser actions. Empty array = task complete.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['CLICK', 'TYPE', 'NAVIGATE', 'SCROLL', 'WAIT', 'PRESS', 'HOVER', 'SCREENSHOT'] },
                selector: { type: 'string', description: 'CSS selector, text content, or ARIA label. For CLICK, TYPE, HOVER.' },
                value: { type: 'string', description: 'Text to type (TYPE), URL (NAVIGATE), direction/px (SCROLL), ms (WAIT), key (PRESS)' },
                expect: { type: 'string', description: 'Exact substring expected in the ARIA snapshot after this action. First failure halts the plan.' },
              },
              required: ['action'],
            },
          },
        },
        required: ['reasoning', 'plan'],
      },
    },
  },
];

// ── Tool execution ────────────────────────────────────────────────────

async function executeTool(toolName, toolInput, runDir) {
  switch (toolName) {
    case 'read_file': {
      const fp = toolInput.filepath || toolInput.path;
      if (!fp) return 'Error: read_file requires a "filepath" argument';
      const filePath = path.join(runDir, fp);
      if (!fs.existsSync(filePath)) return `Error: file not found: ${fp}`;
      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split('\n');
      const offset = toolInput.offset || 0;
      const limit = toolInput.limit || 200;
      const slice = lines.slice(offset, offset + limit);
      return slice.map((l, i) => `${offset + i + 1}\t${l}`).join('\n');
    }
    case 'write_file': {
      const fp = toolInput.filepath || toolInput.path;
      if (!fp) return 'Error: write_file requires a "filepath" argument';
      const filePath = path.join(runDir, fp);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, toolInput.content, 'utf-8');
      return `Wrote ${toolInput.content.length} chars to ${fp}`;
    }
    case 'edit_file': {
      const fp = toolInput.filepath || toolInput.path;
      if (!fp) return 'Error: edit_file requires a "filepath" argument';
      const filePath = path.join(runDir, fp);
      if (!fs.existsSync(filePath)) return `Error: file not found: ${fp}`;
      const content = fs.readFileSync(filePath, 'utf-8');
      const idx = content.indexOf(toolInput.old_string);
      if (idx === -1) return `Error: old_string not found in ${fp}`;
      if (content.indexOf(toolInput.old_string) !== content.lastIndexOf(toolInput.old_string))
        return `Error: old_string appears multiple times in ${fp}`;
      fs.writeFileSync(filePath, content.replace(toolInput.old_string, toolInput.new_string), 'utf-8');
      return `Replaced in ${fp}`;
    }
    case 'search_files': {
      const target = path.join(runDir, (toolInput.filepath || toolInput.path) || 'log.txt');
      try {
        const result = execSync(`grep -n "${(toolInput.pattern || '').replace(/"/g, '\\"')}" "${target}"`, {
          encoding: 'utf-8', timeout: 5000, maxBuffer: 1024 * 1024,
        });
        return result || '(no matches)';
      } catch (err) {
        if (err.code === 1) return '(no matches)';
        return `Error: ${err.message}`;
      }
    }
    case 'run_js': {
      try {
        const tmpFile = path.join(runDir, '.tmp-eval.cjs');
        fs.writeFileSync(tmpFile, toolInput.code || 'console.log("no code")', 'utf-8');
        const result = execSync(`node "${tmpFile}"`, {
          encoding: 'utf-8', timeout: 15000, maxBuffer: 1024 * 1024, cwd: runDir,
        });
        try { fs.unlinkSync(tmpFile); } catch {}
        return result || '(no output)';
      } catch (err) {
        return `Error: ${err.stderr || err.message}`.slice(0, 2000);
      }
    }
    case 'ask_user': {
      const question = toolInput.question || 'Continue?';
      // 120s window keeps a no-human stall well under monitor's 5min kill.
      return _askHuman(runDir, question, 120000);
    }
    case 'get_dom_summary': {
      try {
        // We need the live page — access via the global browser env
        // This runs in the tool execution context; the env reference must be passed
        return '(call from agent — dom summary will be captured in the step)';
      } catch (err) {
        return 'DOM error: ' + err.message;
      }
    }
    case 'browser_eval': {
      try {
        const page = globalThis.__retrodict_page;
        if (!page || page.isClosed()) return 'Error: browser page not available';
        const result = await page.evaluate(toolInput.code || 'JSON.stringify({error:"no code"})');
        const output = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
        // Log browser_eval as an action step so it appears in the log
        _logBrowserAction(runDir, 'browser_eval', output.slice(0, 500));
        return output;
      } catch (err) {
        _logBrowserAction(runDir, 'browser_eval', 'ERROR: ' + err.message.slice(0, 200));
        return 'browser_eval error: ' + err.message.slice(0, 500);
      }
    }
    case 'describe_screenshot': {
      try {
        const ssDir = path.join(runDir, 'media', 'screenshots');
        if (!fs.existsSync(ssDir)) return 'No screenshots directory yet';
        const files = fs.readdirSync(ssDir).filter(f => f.endsWith('.png')).sort();
        if (!files.length) return 'No screenshots available yet';
        const latest = path.join(ssDir, files[files.length - 1]);
        const desc = await describeImage(latest, toolInput.prompt || 'Describe this screenshot');
        return '📸 Vision (' + files[files.length - 1] + '):\n' + desc;
      } catch (err) {
        return 'Vision error: ' + err.message;
      }
    }
    case 'rlm_query': {
      try {
        const filepath = toolInput.filepath || toolInput.path;
        if (!filepath) return 'rlm_query: missing filepath';
        const question = toolInput.question || 'Summarize this file';
        return _runRlmQuery(runDir, question, filepath, toolInput.max_depth || 2);
      } catch (err) {
        return 'rlm_query error: ' + (err.message || err).slice(0, 500);
      }
    }
    case 'declare_impossible': {
      const reason = toolInput.reason || '(no reason given)';
      globalThis.__retrodict_impossible = reason;
      return 'Recorded: task declared impossible. Reason: ' + reason.slice(0, 500);
    }
    default:
      return `Unknown tool: ${toolName}`;
  }
}

// ── Browser action logging ──────────────────────────────────────────

let _browserStepCounter = 0;

function _logBrowserAction(runDir, action, result) {
  try {
    _browserStepCounter++;
    const line = `[STEP browser_${_browserStepCounter}]\n[ACTION] ${action}\n${result.slice(0, 2000)}\n[MATCH] true\n\n`;
    fs.appendFileSync(path.join(runDir, 'logs', 'log.txt'), line, 'utf-8');
  } catch {}
}

// ── RLM recursive sub-agent ──────────────────────────────────────────

/**
 * Delegate reading/understanding of a long file to a recursive Claude Code
 * sub-agent via the bundled rlm-query script. The sub-agent reads the file
 * recursively (slicing or delegating) and returns an answer. This is the
 * "no truncation" path for ultra-long context.
 */
function _runRlmQuery(runDir, question, filepath, maxDepth) {
  const rlmScript = path.resolve(import.meta.dirname, '..', 'rlm', 'scripts', 'rlm-query');
  const taskName = 'rlm-' + Date.now().toString(36);
  const rlmDir = path.join(runDir, '.rlm', taskName);
  const promptFile = path.join(rlmDir, 'prompt.md');
  const outFile = path.join(rlmDir, 'result.out');
  fs.mkdirSync(rlmDir, { recursive: true });

  const absFile = path.isAbsolute(filepath) ? filepath : path.resolve(runDir, filepath);
  if (!fs.existsSync(absFile)) return 'rlm_query: file not found: ' + filepath;

  const prompt = 'Answer the following question by reading the context file provided to you. ' +
    'The context file may be very large — slice it with bash tools (head/tail/sed/split/csplit) ' +
    'and/or delegate chunks to rlm-batch sub-agents rather than reading it all into your context.\n\n' +
    'QUESTION: ' + question + '\n\nPrint your final answer to stdout.';
  fs.writeFileSync(promptFile, prompt, 'utf-8');

  const cmd = `"${rlmScript}" "${promptFile}" "${outFile}" --context "${absFile}" --max-depth ${maxDepth} --timeout 240 --task ${taskName}`;
  try {
    execSync(cmd, { encoding: 'utf-8', timeout: 260000, maxBuffer: 8 * 1024 * 1024, cwd: runDir });
  } catch (err) {
    // timeout or script error — fall through and return whatever output exists
  }
  const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf-8').trim() : '';
  return '📚 RLM result:\n' + (out || '(no output — sub-agent may have failed)').slice(0, 8000);
}

// ── User input helper ────────────────────────────────────────────────

/**
 * Ask the human a question and wait for an answer.
 *
 * The question is persisted to `question.txt` in the run dir so the web UI can
 * surface it and post an answer back to `answer.txt` (POST /api/answer). On a
 * real terminal (CLI launch) we still read stdin directly; otherwise we poll
 * the answer file until it appears or we time out (running autonomously).
 */
async function _askHuman(runDir, question, timeoutMs) {
  const qFile = path.join(runDir, 'question.txt');
  const aFile = path.join(runDir, 'answer.txt');
  try { fs.writeFileSync(qFile, question, 'utf-8'); } catch {}

  process.stdout.write('\n' + '='.repeat(50) + '\n');
  process.stdout.write('🤖 Agent asks: ' + question + '\n');

  // Interactive CLI — read straight from the terminal.
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.stdout.write('You: ');
    const answer = _readStdin(timeoutMs);
    _clearAskFiles(qFile, aFile);
    return answer;
  }

  // Web / background — poll for a posted answer.
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if (fs.existsSync(aFile)) {
        const answer = fs.readFileSync(aFile, 'utf-8').trim();
        _clearAskFiles(qFile, aFile);
        process.stdout.write('🙋 Human answered: ' + answer + '\n');
        return answer;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  _clearAskFiles(qFile, aFile);
  return '(no human available — running autonomously)';
}

function _clearAskFiles(qFile, aFile) {
  try { fs.unlinkSync(qFile); } catch {}
  try { fs.unlinkSync(aFile); } catch {}
}

function _readStdin(timeoutMs) {
  // In non-interactive runs (no TTY on stdout — background/monitor, output piped to a
  // file), don't block: return immediately so the agent continues autonomously.
  if (!process.stdin.isTTY || !process.stdout.isTTY) return '(no human available — running autonomously)';

  const buf = Buffer.alloc(4096);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const n = fs.readSync(0, buf, 0, buf.length);
      if (n > 0) {
        const answer = buf.toString('utf-8', 0, n).trim();
        process.stdout.write('\n');
        return answer;
      }
    } catch {}
    const waitUntil = Date.now() + 200;
    while (Date.now() < waitUntil) {}
  }
  return '(no response — timed out)';
}

// ── Main invoke function ──────────────────────────────────────────────

/**
 * Run a multi-turn conversation with DeepSeek. Retries on network errors.
 * Returns { plan, usage, toolRounds, text }.
 */
export async function invokeWithTools({ system, messages, runDir, maxTokens = 16384 }) {
  if (!MINIMAX_KEY) throw new Error('deepseek_key not set — add it to dreambox/.env');

  let currentMessages = [
    { role: 'system', content: system },
    ...messages,
  ];

  let totalUsage = { input: 0, output: 0 };
  let toolRounds = 0;
  let finalPlan = null;
  let finalText = '';
  globalThis.__retrodict_impossible = null;

  while (toolRounds < MAX_TOOL_ROUNDS) {
    toolRounds++;

    const resp = await _callWithRetry(() =>
      getClient().chat.completions.create({
        model: MODEL,
        max_tokens: maxTokens,
        messages: currentMessages,
        tools: TOOLS,
        tool_choice: 'auto',
      })
    );

    const choice = resp.choices[0];
    const msg = choice.message;

    totalUsage.input += resp.usage?.prompt_tokens || 0;
    totalUsage.output += resp.usage?.completion_tokens || 0;
    currentMessages.push(msg);
    if (msg.content) finalText = msg.content;

    if (!msg.tool_calls || msg.tool_calls.length === 0) break;

    for (const toolCall of msg.tool_calls) {
      const toolName = toolCall.function.name;
      let toolInput;
      try { toolInput = JSON.parse(toolCall.function.arguments); } catch { toolInput = {}; }

      // Never let a tool call crash the whole run — surface the error to the model.
      let result;
      try {
        result = await executeTool(toolName, toolInput, runDir);
      } catch (err) {
        result = `Tool error (${toolName}): ${err.message || err}`;
      }

      if (toolName === 'submit_actions') {
        finalPlan = { actions: toolInput.plan || [], reasoning: toolInput.reasoning || '' };
      }

      currentMessages.push({ role: 'tool', tool_call_id: toolCall.id, content: result });
    }

    if (finalPlan) break;
  }

  const impossible = globalThis.__retrodict_impossible || null;
  globalThis.__retrodict_impossible = null;
  return {
    plan: finalPlan,
    text: finalText,
    usage: totalUsage,
    toolRounds,
    truncated: false,
    impossible,
    stopReason: finalPlan ? 'submit_actions' : (toolRounds >= MAX_TOOL_ROUNDS ? 'max_tool_rounds' : 'end_turn'),
  };
}

/** Call fn with up to 3 retries on transient network errors. */
async function _callWithRetry(fn, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = err?.message || '';
      const isNetErr = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|terminated|socket hang up|network/i.test(msg);
      if (isNetErr && attempt < retries) {
        const delay = (attempt + 1) * 2000;
        process.stderr.write('\n⚠️  Network error (attempt ' + (attempt + 1) + '/' + retries + '): ' + msg.slice(0, 60) + ' — retrying in ' + (delay / 1000) + 's\n');
        await new Promise(r => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Quick single-turn invoke (no tools) for parse retries.
 */
export async function invokeSimple({ system, messages, maxTokens = 4096 }) {
  if (!MINIMAX_KEY) throw new Error('MINIMAX_API_KEY not set');

  const resp = await getClient().chat.completions.create({
    model: MODEL,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: system },
      ...messages,
    ],
  });

  const text = resp.choices[0]?.message?.content || '';
  const usage = {
    input: resp.usage?.prompt_tokens || 0,
    output: resp.usage?.completion_tokens || 0,
    totalInput: resp.usage?.prompt_tokens || 0,
  };

  return { text, usage, truncated: resp.choices[0]?.finish_reason === 'length', stopReason: resp.choices[0]?.finish_reason };
}

/**
 * Estimate USD cost (DeepSeek list prices).
 * deepseek-chat: $0.27 input, $1.10 output per MTok (cached reads: 0.07)
 */
export function cost({ input, output }) {
  // MiniMax M3: $0.50 input, $2.00 output per MTok
  const inputPerM = 0.50;
  const outputPerM = 2.00;
  return (input * inputPerM + output * outputPerM) / 1_000_000;
}

export { MODEL };
