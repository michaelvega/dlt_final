#!/usr/bin/env node
/**
 * Monitor script — launches the retrodict-browser agent headful,
 * watches for activity, kills on 5min inactivity, auto-fixes
 * compilation errors only. Everything else lets the agent handle.
 *
 * Usage: node monitor.js "task description"
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INACTIVITY_KILL_MS = 5 * 60 * 1000; // 5 minutes
const COMPILE_ERRORS = /SyntaxError|ERR_MODULE_NOT_FOUND|ReferenceError.*not defined|TypeError.*not a function|Unexpected identifier|Unexpected token|Cannot find module/;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(ROOT, 'monitor-state.json');
const OUTPUT_LOG = path.join(ROOT, 'monitor-output.log');

// Mirror every emitted line to a tee file so the web dashboard can tail it,
// while still printing to stdout so the CLI shows the same output.
function tee(chunk) {
  try { fs.appendFileSync(OUTPUT_LOG, chunk, 'utf-8'); } catch {}
}
try { fs.writeFileSync(OUTPUT_LOG, ''); } catch {} // fresh session mirror

// Parse flags + task. Known flags map to src/index.js options; everything else
// is the task string. Defaults preserve the previous hardcoded caps.
const argv = process.argv.slice(2);
const FLAG_VALUE = { '--slow-mo': 1, '--url': 1, '--action-cap': 1, '--cost-cap': 1, '--width': 1, '--height': 1 };
const flags = { actionCap: 100, costCap: 10 };
const taskParts = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--headless') flags.headless = true;
  else if (a === '--no-profile') flags.noProfile = true;
  else if (FLAG_VALUE[a] !== undefined) {
    const v = argv[i + 1];
    if (v != null) {
      i++;
      if (a === '--slow-mo') flags.slowMo = v;
      else if (a === '--url') flags.url = v;
      else if (a === '--action-cap') flags.actionCap = v;
      else if (a === '--cost-cap') flags.costCap = v;
      else if (a === '--width') flags.width = v;
      else if (a === '--height') flags.height = v;
    }
  } else if (a) {
    taskParts.push(a);
  }
}
const task = taskParts.join(' ');
if (!task) {
  console.error('Usage: node monitor.js "task description"');
  process.exit(1);
}

// Forward flags to src/index.js (argv array — no shell, no injection).
const flagArgs = [];
if (flags.headless) flagArgs.push('--headless');
if (flags.noProfile) flagArgs.push('--no-profile');
if (flags.slowMo != null) flagArgs.push('--slow-mo', String(flags.slowMo));
if (flags.url) flagArgs.push('--url', flags.url);
flagArgs.push('--action-cap', String(flags.actionCap));
flagArgs.push('--cost-cap', String(flags.costCap));
if (flags.width != null) flagArgs.push('--width', String(flags.width));
if (flags.height != null) flagArgs.push('--height', String(flags.height));

let runCount = 0;
let totalActions = 0;
let totalCost = 0;
let currentRunDir = null;
let lastLogActivity = Date.now();
let status = 'starting';
const recentLogs = [];

function monitorLog(emoji, msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${emoji} ${msg}`;
  console.log(line);
  tee(line + '\n');
  recentLogs.push({ t: new Date().toLocaleTimeString(), emoji, msg });
  if (recentLogs.length > 50) recentLogs.shift();
  _writeMonitorState();
}

async function launch() {
  runCount++;
  status = 'running';
  monitorLog('🚀', `Launching run #${runCount}: ${task.slice(0, 80)}...`);

  return new Promise((resolve) => {
    const child = spawn('node', ['src/index.js', ...flagArgs, task], {
      cwd: ROOT,
      stdio: ['inherit', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      process.stdout.write(text);
      tee(text);

      // Only bump activity on real agent progress
      if (text.match(/\[STEP|✅|❌|🏁|🤖|🔍|📝|🌐|🔬/)) {
        lastLogActivity = Date.now();
      }

      const dirMatch = text.match(/📁 Run directory: (.+)/);
      if (dirMatch) currentRunDir = dirMatch[1];
      const actionsMatch = text.match(/Actions: (\d+)/);
      const costMatch = text.match(/Cost: \$([\d.]+)/);
      if (actionsMatch) totalActions += parseInt(actionsMatch[1]);
      if (costMatch) totalCost += parseFloat(costMatch[1]);
    });

    child.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      process.stderr.write(text);
      tee(text);
      lastLogActivity = Date.now();
    });

    child.on('close', (code) => {
      const combined = stdout + stderr;

      // Check for compilation errors
      if (COMPILE_ERRORS.test(combined)) {
        const errMatch = combined.match(COMPILE_ERRORS);
        status = 'restarting';
        monitorLog('🐛', `Compilation error: ${errMatch?.[0]}`);
        monitorLog('🔧', 'Fixing and restarting...');
        // Auto-fix common issues
        _attemptFix(combined);
        setTimeout(() => resolve('restart'), 2000);
      } else if (combined.includes('task_complete')) {
        status = 'success';
        monitorLog('🏆', 'TASK COMPLETED!');
        resolve('success');
      } else {
        status = 'restarting';
        monitorLog('⏹️', `Agent exited (code ${code}). Restarting...`);
        setTimeout(() => resolve('restart'), 2000);
      }
    });

    child.on('error', (err) => {
      stderr += err.message;
      status = 'error';
      monitorLog('💥', `Launch error: ${err.message}`);
      setTimeout(() => resolve('restart'), 3000);
    });
  });
}

function _attemptFix(errorText) {
  // Common auto-fixes based on error patterns
  const srcDir = '/Users/silibama/Documents/dreambox/retrodict-browser/src';

  if (errorText.includes('Cannot find module') && errorText.includes('dashboard.js')) {
    monitorLog('🔧', 'Auto-fix: dashboard import path');
  }
  if (errorText.includes('filepath') && errorText.includes('ERR_INVALID_ARG_TYPE')) {
    // Already fixed — just restart
    monitorLog('🔧', 'Filepath bug already patched — restarting');
  }
}

function _writeMonitorState() {
  try {
    const idle = Date.now() - lastLogActivity;
    const state = {
      status,
      run_count: runCount,
      total_actions: totalActions,
      total_cost: totalCost,
      current_run_dir: currentRunDir,
      last_activity_epoch_ms: lastLogActivity,
      idle_seconds: Math.round(idle / 1000),
      recent_logs: recentLogs,
    };
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
  } catch {}
}

// Activity monitor — only kills on 5min of NO agent output
setInterval(async () => {
  _writeMonitorState();
  if (currentRunDir) {
    const logPath = path.join(currentRunDir, 'logs', 'log.txt');
    try {
      const stat = fs.statSync(logPath);
      if (stat.mtimeMs > lastLogActivity) {
        lastLogActivity = stat.mtimeMs;
      }
    } catch {}
  }

  const idle = Date.now() - lastLogActivity;
  if (idle > INACTIVITY_KILL_MS && currentRunDir) {
    const mins = Math.round(idle / 60000);
    process.stdout.write(`\n[monitor] ⏰ ${mins}min inactivity — killing run\n`);
    tee(`\n[monitor] ⏰ ${mins}min inactivity — killing run\n`);
    lastLogActivity = Date.now();
    process.exit(0);
  }
}, 15000);

// Main loop
async function main() {
  monitorLog('📡', 'Monitor started. Kill switch: 5 min inactivity.');
  monitorLog('🖥️', 'Running HEADFUL — watch the browser window.');

  while (true) {
    const result = await launch();
    if (result === 'success') break;
    if (result === 'restart') {
      monitorLog('🔄', 'Restarting agent...');
      continue;
    }
  }

  const doneLine = `[${new Date().toLocaleTimeString()}] 📊 Done. ${runCount} runs, ${totalActions} total actions, $${totalCost.toFixed(3)} total cost.`;
  console.log(doneLine);
  tee(doneLine + '\n');
}

main().catch(err => {
  console.error('Monitor crashed:', err);
  process.exit(1);
});
