/**
 * Monitor process manager + SSE streaming for the `--serve` dashboard server.
 *
 * `monitor.js` tees all of its output (its own log lines + the child agent's
 * stdout/stderr) to `monitor-output.log`, in addition to printing to stdout.
 * This module tails that file so the web dashboard mirrors the CLI exactly,
 * regardless of whether `monitor.js` was launched from the terminal or via
 * `POST /api/run`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_LOG = path.join(ROOT, 'monitor-output.log');
const STATE_PATH = path.join(ROOT, 'monitor-state.json');
const RUNS_ROOT = path.join(ROOT, 'runs');
const BACKLOG_BYTES = 50 * 1024;
const POLL_MS = 500;

class MonitorManager {
  constructor() {
    this.clients = new Set();
    this.proc = null;        // web-spawned child (null when CLI-launched)
    this.task = '';
    this.status = 'idle';    // idle | running | success | exited
    this.currentRunDir = ''; // full path to the latest run directory
    this._tailOffset = 0;    // bytes of OUTPUT_LOG already consumed
    this._tailTimer = null;
  }

  // ── /api/run: spawn monitor.js from the web ──────────────────────

  run(task, flags = {}) {
    if (this.proc && this.proc.exitCode === null) {
      return { ok: true, alreadyRunning: true, task: this.task };
    }
    this.task = task || '';
    this.status = 'running';
    this._tailOffset = 0; // new session truncates the tee file — read from the top
    this._ensureTailer(); // keep run_dir/status current even before any SSE client
    const flagArgs = _flagsToArgv(flags);
    this.proc = spawn('node', ['monitor.js', ...flagArgs, task], {
      cwd: ROOT,
      stdio: 'inherit', // echo to the `--serve` terminal — the CLI mirror
    });
    this.proc.on('close', (code) => {
      if (this.status !== 'success') this.status = 'exited';
      this.broadcast({ type: 'status', status: this.status, exitCode: code });
      this.proc = null;
    });
    this.proc.on('error', (err) => {
      this.status = 'exited';
      this.broadcast({ type: 'status', status: this.status, error: err.message });
      this.proc = null;
    });
    return { ok: true, alreadyRunning: false, task: this.task };
  }

  // ── /api/status ──────────────────────────────────────────────────

  getStatus() {
    return {
      running: !!(this.proc && this.proc.exitCode === null),
      task: this.task,
      status: this.status,
      currentRunDir: this.currentRunDir || this._stateFileRunDir(),
      pid: this.proc?.pid ?? null,
    };
  }

  _stateFileRunDir() {
    try {
      const s = JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8'));
      return s.current_run_dir || '';
    } catch { return ''; }
  }

  // ── SSE ──────────────────────────────────────────────────────────

  subscribe(res) {
    this.clients.add(res);
    this._send(res, 'hello', JSON.stringify({
      status: this.status,
      task: this.task,
      currentRunDir: this.currentRunDir || this._stateFileRunDir(),
    }));
    // Replay the recent tail so a late-connecting client sees what happened,
    // then keep streaming live deltas. This also recovers run_dir/status from
    // a CLI-launched run that completed before the page was opened.
    const backlog = this._readTail();
    this._ingest(backlog);
    if (backlog) this._send(res, 'out', JSON.stringify({ type: 'out', text: backlog }));
    if (!this._tailTimer) this._tailOffset = this._fileSize(); // late connect: backlog covers history
    this._ensureTailer();
    res.on('close', () => this.clients.delete(res));
  }

  _send(res, event, data) {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(`event: ${event}\ndata: ${data}\n\n`); } catch {}
  }

  broadcast(msg) {
    const payload = JSON.stringify(msg);
    for (const res of this.clients) this._send(res, msg.type, payload);
  }

  // ── Tail monitor-output.log ──────────────────────────────────────

  _ensureTailer() {
    if (this._tailTimer) return;
    this._tailTimer = setInterval(() => this._poll(), POLL_MS);
  }

  _fileSize() {
    try { return fs.statSync(OUTPUT_LOG).size; } catch { return 0; }
  }

  _readTail() {
    try { return fs.readFileSync(OUTPUT_LOG, 'utf-8').slice(-BACKLOG_BYTES); } catch { return ''; }
  }

  _ingest(text) {
    if (!text) return;
    const runDirMatch = text.match(/📁 Run directory: (.+)/);
    if (runDirMatch) {
      const dir = runDirMatch[1].trim();
      if (dir !== this.currentRunDir) {
        this.currentRunDir = dir;
        this.broadcast({ type: 'run_dir', dir, dirName: path.basename(dir) });
      }
    }
    if (/🏆 TASK COMPLETED!/.test(text)) this.status = 'success';
    else if (/📡 Monitor started/.test(text) && this.status !== 'success') this.status = 'running';
    if (/⏰.*inactivity — killing run/.test(text)) this.status = 'exited';
  }

  _poll() {
    let text = '';
    try {
      const size = fs.statSync(OUTPUT_LOG).size;
      if (size < this._tailOffset) this._tailOffset = 0; // file truncated (new session)
      if (size > this._tailOffset) {
        const buf = Buffer.alloc(size - this._tailOffset);
        const fd = fs.openSync(OUTPUT_LOG, 'r');
        fs.readSync(fd, buf, 0, buf.length, this._tailOffset);
        fs.closeSync(fd);
        this._tailOffset = size;
        text = buf.toString('utf-8');
      }
    } catch { return; }

    if (!text) return;
    this._ingest(text);
    this.broadcast({ type: 'out', text });
  }
}

/** Convert a flags object to `monitor.js` argv (safe array — no shell). */
function _flagsToArgv(f) {
  const a = [];
  if (f.headless) a.push('--headless');
  if (f.noProfile) a.push('--no-profile');
  if (f.slowMo != null && f.slowMo !== '') a.push('--slow-mo', String(f.slowMo));
  if (f.url) a.push('--url', f.url);
  if (f.actionCap != null && f.actionCap !== '') a.push('--action-cap', String(f.actionCap));
  if (f.costCap != null && f.costCap !== '') a.push('--cost-cap', String(f.costCap));
  if (f.width != null && f.width !== '') a.push('--width', String(f.width));
  if (f.height != null && f.height !== '') a.push('--height', String(f.height));
  return a;
}

/** Rebuild runs-index.json after a delete (mirrors index.js _writeRunIndex). */
function _rewriteRunIndex() {
  try {
    const entries = fs.readdirSync(RUNS_ROOT, { withFileTypes: true });
    const runs = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const mPath = path.join(RUNS_ROOT, e.name, 'metrics.json');
      if (fs.existsSync(mPath)) {
        const m = JSON.parse(fs.readFileSync(mPath, 'utf-8'));
        runs.push({
          dir: e.name,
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
    runs.sort((a, b) => {
      const am = fs.statSync(path.join(RUNS_ROOT, a.dir, 'metrics.json')).mtimeMs;
      const bm = fs.statSync(path.join(RUNS_ROOT, b.dir, 'metrics.json')).mtimeMs;
      return bm - am;
    });
    fs.writeFileSync(path.join(ROOT, 'runs-index.json'), JSON.stringify(runs, null, 2));
  } catch {}
}

const manager = new MonitorManager();

/**
 * Route /api/* requests from the `--serve` server. Returns true if handled.
 * `urlPath` is the request pathname (e.g. "/api/run").
 */
export function handleApi(req, res, urlPath) {
  const method = req.method || 'GET';

  if (method === 'POST' && urlPath === '/api/run') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let task = '';
      let flags = {};
      try {
        const j = JSON.parse(body || '{}');
        task = (j.task || '').trim();
        flags = {
          headless: !!j.headless,
          noProfile: !!j.noProfile,
          slowMo: j.slowMo,
          url: j.url,
          actionCap: j.actionCap,
          costCap: j.costCap,
          width: j.width,
          height: j.height,
        };
      } catch {}
      if (!task) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'task is required' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manager.run(task, flags)));
    });
    return true;
  }

  if (method === 'GET' && urlPath === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    manager.subscribe(res);
    const hb = setInterval(() => {
      if (res.writableEnded || res.destroyed) { clearInterval(hb); return; }
      try { res.write(': ping\n\n'); } catch { clearInterval(hb); }
    }, 15000);
    res.on('close', () => clearInterval(hb));
    return true;
  }

  if (method === 'GET' && urlPath === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(manager.getStatus()));
    return true;
  }

  // POST /api/answer — write a human's answer to the agent's ask_user mailbox.
  if (method === 'POST' && urlPath === '/api/answer') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let dir = '', answer = '';
      try { const j = JSON.parse(body || '{}'); dir = j.dir || ''; answer = j.answer ?? ''; } catch {}
      const safe = path.basename(dir || '');
      if (!safe || safe !== dir) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid dir' }));
        return;
      }
      try {
        fs.mkdirSync(path.dirname(path.join(RUNS_ROOT, safe, 'answer.txt')), { recursive: true });
        fs.writeFileSync(path.join(RUNS_ROOT, safe, 'answer.txt'), String(answer), 'utf-8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return true;
  }

  // DELETE /api/runs/:dir — remove a run (CRUD). Refuses the in-flight run.
  if (method === 'DELETE' && urlPath.startsWith('/api/runs/')) {
    const dir = decodeURIComponent(urlPath.slice('/api/runs/'.length));
    const safe = path.basename(dir);
    const active = path.basename(manager.getStatus().currentRunDir || '');
    if (!safe || safe !== dir || safe === active) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: safe === active ? 'cannot delete the running run' : 'invalid dir' }));
      return true;
    }
    try {
      fs.rmSync(path.join(RUNS_ROOT, safe), { recursive: true, force: true });
      _rewriteRunIndex();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return true;
  }

  return false;
}
