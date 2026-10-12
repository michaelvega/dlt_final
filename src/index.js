#!/usr/bin/env node
/**
 * Retrodict Browser Agent — CLI entry point.
 *
 * Usage:
 *   node src/index.js "send an email to alice@gmail.com saying hello"
 *   node src/index.js --headless "search for flights to Tokyo"
 *   node src/index.js --url https://example.com "find the pricing page"
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BrowserEnv } from './browser-env.js';
import { Runner } from './runner.js';
import { handleApi } from './monitor-server.js';
import { handleDatasetLearningV2Api } from './dataset-learning-v2/http.js';
import { handleSyntheticApi } from './synthetic-data/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNS_ROOT = path.resolve(__dirname, '..', 'runs');
const PROJECT_ROOT = path.resolve(__dirname, '..');

function usage() {
  console.log(`Retrodict Browser Agent

Usage:
  node src/index.js [options] <task>

Options:
  --headless       Run browser in headless mode (default: visible)
  --slow-mo <ms>   Delay between actions in ms (default: 200)
  --url <url>      Starting URL (default: inferred from task)
  --action-cap <n> Max actions before giving up (default: 500)
  --cost-cap <usd> Max USD cost (default: 20)
  --width <px>     Viewport width (default: 1280)
  --height <px>    Viewport height (default: 720)
  --no-profile     Use bundled Chromium instead of real Chrome profile
  --serve [port]   Start dashboard server (default port: 8080)
  --resume [dir]   Resume an existing run (dir path, or "latest")

Examples:
  node src/index.js "compose and send an email to alice@gmail.com with subject 'Hello' and body 'Long time no see!'"
  node src/index.js --headless "search Google for retrodict paper and summarize the results"
  node src/index.js --url https://example.com "fill out the contact form"`);
}

async function main() {
  const args = process.argv.slice(2);

  const serveOnly = args.includes('--serve');

  if (!serveOnly && (args.length === 0 || args.includes('--help') || args.includes('-h'))) {
    usage();
    process.exit(args.length === 0 ? 1 : 0);
  }

  // Parse flags
  const opts = {
    headless: false,
    slowMo: 200,
    startUrl: null,
    actionCap: 500,
    costCap: 20,
    width: 1280,
    height: 720,
    useRealChrome: true,
    resume: null,
  };

  let task = '';
  let i = 0;
  while (i < args.length) {
    switch (args[i]) {
      case '--headless': opts.headless = true; break;
      case '--slow-mo': opts.slowMo = parseInt(args[++i]); break;
      case '--url': opts.startUrl = args[++i]; break;
      case '--action-cap': opts.actionCap = parseInt(args[++i]); break;
      case '--cost-cap': opts.costCap = parseFloat(args[++i]); break;
      case '--width': opts.width = parseInt(args[++i]); break;
      case '--height': opts.height = parseInt(args[++i]); break;
      case '--serve': opts.serve = true; break;
      case '--no-profile': opts.useRealChrome = false; break;
      case '--resume': opts.resume = args[++i] || 'latest'; break;
      default:
        if (args[i] && !args[i].startsWith('--')) {
          task += (task ? ' ' : '') + args[i];
        }
    }
    i++;
  }

  if (!serveOnly && !task) {
    console.error('Error: no task provided. Use --serve to launch dashboard only.');
    usage();
    process.exit(1);
  }

  // Handle --serve mode
  if (opts.serve) {
    const port = opts.port || 8080;
    console.log('📡 API server on http://localhost:' + port);
    console.log('   Frontend: http://localhost:5173  (cd web && npm run dev)');
    // Simple static file server + /api/* (monitor launch + live SSE stream)
    const { createServer } = await import('node:http');
    const server = createServer(async (req, res) => {
      const { readFileSync, existsSync } = await import('node:fs');
      const urlPath = (req.url || '/').split('?')[0];
      // Delegate /api/* to the monitor process manager + SSE stream.
      if (urlPath.startsWith('/api/')) {
        if (handleApi(req, res, urlPath) || handleDatasetLearningV2Api(req, res, urlPath) || handleSyntheticApi(req, res, urlPath)) return;
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unknown api route' }));
        return;
      }
      const filePath = path.join(PROJECT_ROOT, urlPath);
      if (existsSync(filePath)) {
        const ext = path.extname(filePath);
        const mime = { '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.txt': 'text/plain', '.md': 'text/markdown' }[ext] || 'text/plain';
        res.writeHead(200, { 'Content-Type': mime, 'Access-Control-Allow-Origin': '*' });
        res.end(readFileSync(filePath));
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.listen(port);
    console.log('   Press Ctrl+C to stop\n');
    // Keep alive until Ctrl+C
    await new Promise(() => {});
    return;
  }

  // Resolve run directory: resume an existing run, or create a new one.
  let runDir;
  if (opts.resume) {
    runDir = opts.resume === 'latest'
      ? _latestRunDir(RUNS_ROOT)
      : path.resolve(opts.resume);
    if (!runDir || !fs.existsSync(path.join(runDir, 'metrics.json'))) {
      console.error('Error: --resume requires a valid run dir with metrics.json (got: ' + opts.resume + ')');
      process.exit(1);
    }
    console.log('🔁 Resuming run: ' + runDir);
  } else {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5).replace('T', '-');
    runDir = path.join(RUNS_ROOT, `run-${ts}`);
    console.log('📁 Run directory: ' + runDir);
  }

  // Write an initial metrics.json so the dashboard shows the task immediately
  // (runner.js overwrites it with the final metrics when the run ends).
  if (!opts.resume) {
    try {
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, 'metrics.json'), JSON.stringify({
        task, actions: 0, invocations: 0, surprises: 0, failed_plans: 0,
        escalation_tier: 0, cost_usd: 0, wall_seconds: 0, stop_reason: 'running',
      }, null, 2) + '\n', 'utf-8');
    } catch {}
  }

  // Write initial run index so dashboard shows this run immediately
  _writeRunIndex(RUNS_ROOT, PROJECT_ROOT);
  console.log('🎯 Task: ' + task);
  console.log('🖥️  Headless: ' + opts.headless);
  console.log('');

  // Launch browser
  const env = new BrowserEnv({
    headless: opts.headless,
    slowMo: opts.slowMo,
    width: opts.width,
    height: opts.height,
    useRealChrome: opts.useRealChrome,
  });

  try {
    await env.launch();
    console.log('🚀 Browser launched\n');

    const runner = new Runner(env, {
      task,
      runDir,
      startUrl: opts.startUrl,
      actionCap: opts.actionCap,
      costCapUsd: opts.costCap,
      resume: !!opts.resume,
    });

    // Generate initial dashboard and open it
    const { generateDashboard } = await import('./dashboard.js');
    const dashPath = generateDashboard(runDir, { task, stepNo: 0, actionsTaken: 0, surprises: 0, invocations: 0, escalationTier: 0 });
    console.log(`📊 Dashboard: ${dashPath}`);
    const { execSync } = await import('node:child_process');
    // Open the React app's run view instead of the static dashboard.html.
    execSync(`open "http://localhost:5173/run/${path.basename(runDir)}"`, { stdio: 'ignore' });

    const metrics = await runner.run();

    console.log('\n' + '─'.repeat(50));
    console.log('Stop reason: ' + metrics.stop_reason);
    console.log('Actions: ' + metrics.actions + ' | Invocations: ' + metrics.invocations);
    console.log('Surprises: ' + metrics.surprises + ' | Escalation: tier ' + metrics.escalation_tier);
    console.log('Tokens: ' + (metrics.input_tokens + metrics.output_tokens).toLocaleString() + ' | Cost: $' + metrics.cost_usd);
    console.log('Wall time: ' + metrics.wall_seconds + 's');
    console.log('Dashboard: http://localhost:5173 (run `node src/index.js --serve` + `cd web && npm run dev`)');
    console.log('─'.repeat(50));

  } finally {
    _writeRunIndex(RUNS_ROOT, PROJECT_ROOT);
    await env.close();
    console.log('🔒 Browser closed');
  }
}

function _latestRunDir(runsRoot) {
  try {
    const dirs = fs.readdirSync(runsRoot, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(runsRoot, d.name, 'metrics.json')))
      .map(d => ({ name: d.name, mtime: fs.statSync(path.join(runsRoot, d.name, 'metrics.json')).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    return dirs.length ? path.join(runsRoot, dirs[0].name) : null;
  } catch {
    return null;
  }
}

function _writeRunIndex(runsRoot, projectRoot) {
  try {
    const entries = fs.readdirSync(runsRoot, { withFileTypes: true });
    const runs = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const mPath = path.join(runsRoot, entry.name, 'metrics.json');
      if (fs.existsSync(mPath)) {
        const m = JSON.parse(fs.readFileSync(mPath, 'utf-8'));
        runs.push({
          dir: entry.name,
          task: m.task || '',
          actions: m.actions || 0,
          surprises: m.surprises || 0,
          cost_usd: m.cost_usd || 0,
          stop_reason: m.stop_reason || '',
          wall_seconds: m.wall_seconds || 0,
          escalation_tier: m.escalation_tier || 0,
        });
      }
    }
    // Sort by metrics.json mtime (newest first)
    runs.sort((a, b) => {
      const am = fs.statSync(path.join(runsRoot, a.dir, 'metrics.json')).mtimeMs;
      const bm = fs.statSync(path.join(runsRoot, b.dir, 'metrics.json')).mtimeMs;
      return bm - am;
    });
    fs.writeFileSync(path.join(projectRoot, 'runs-index.json'), JSON.stringify(runs, null, 2));
  } catch {}
}

main().catch(err => {
  console.error('💥 Fatal:', err);
  process.exit(1);
});
