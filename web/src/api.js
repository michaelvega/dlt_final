/**
 * Data access layer — reads static files + API from the `--serve` backend
 * (port 8080), proxied by Vite. Zero backend changes: parsing is reimplemented
 * client-side where the server serves raw files.
 */

async function getText(url) {
  try {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) return '';
    return await r.text();
  } catch {
    return '';
  }
}

async function getJSON(url) {
  const t = await getText(url);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

/** Shared fetch for the JSON APIs. `{ ok, ...body }`, or `{ ok, rows }` for arrays. */
async function requestJson(url, options = {}) {
  try {
    const r = await fetch(url, options);
    const data = await r.json().catch(() => null);
    if (Array.isArray(data)) return { ok: r.ok, rows: data };
    return { ok: r.ok, ...(data || {}) };
  } catch {
    return { ok: false, error: 'Server unreachable' };
  }
}

export async function postJson(url, body) {
  return requestJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

export async function putJson(url, body) {
  return requestJson(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

export async function patchJson(url, body) {
  return requestJson(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

export async function deleteJson(url) {
  return requestJson(url, { method: 'DELETE' });
}

/** ── Browser agent — run index + static files ─────────────────────────── */

/** Array of { dir, task, actions, surprises, cost_usd, stop_reason, wall_seconds, escalation_tier } */
export async function fetchRunIndex() {
  return (await getJSON('/runs-index.json')) || [];
}

/** Full metrics for one run. */
export async function fetchMetrics(dir) {
  return await getJSON(`/runs/${dir}/metrics.json`);
}

/** Client-side port of src/log-writer.js parseLog. */
export function parseLogText(text) {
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
      current = { step: parseInt(line.slice(6, -1), 10), action: '', url: '', aria: '', dom: '', expect: '', matched: true, screenshot: '' };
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

export async function fetchSteps(dir) {
  return parseLogText(await getText(`/runs/${dir}/logs/log.txt`));
}

export function parseTranscript(text) {
  return text.trim().split('\n').map(line => {
    try {
      const e = JSON.parse(line);
      const resp = e.response || '';
      const s = resp.split(/[.!?]\s/)[0] || '';
      return {
        invocation: e.invocation ?? '?',
        action: e.has_plan ? 'Plan' : (e.tool_rounds > 1 ? 'Tools' : 'Think'),
        thought: s.slice(0, 150) + (s.length > 150 ? '…' : ''),
      };
    } catch { return null; }
  }).filter(Boolean);
}

export async function fetchThoughts(dir) {
  return parseTranscript(await getText(`/runs/${dir}/logs/transcript.jsonl`));
}

export async function fetchPlaybook(dir) {
  return await getText(`/runs/${dir}/playbook.md`);
}

export async function fetchLog(dir) {
  return await getText(`/runs/${dir}/logs/log.txt`);
}

/** Project-level global TAXONOMY.md. */
export async function fetchGlobalTaxonomy() {
  return await getText('/TAXONOMY.md');
}

/** ── Browser agent — launcher + live stream (src/monitor-server.js) ── */

export async function runMonitor(task, flags = {}) {
  try {
    const r = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, ...flags }),
    });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, ...(j || {}) };
  } catch {
    return { ok: false, error: 'Server unreachable — is `node src/index.js --serve` running?' };
  }
}

export async function fetchAgentStatus() {
  return await getJSON('/api/status');
}

export async function submitAnswer(dir, answer) {
  try {
    const r = await fetch('/api/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir, answer }),
    });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, ...(j || {}) };
  } catch {
    return { ok: false, error: 'Server unreachable' };
  }
}

export async function fetchQuestion(dir) {
  return await getText(`/runs/${dir}/question.txt`);
}

export async function deleteRun(dir) {
  try {
    const r = await fetch(`/api/runs/${encodeURIComponent(dir)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, ...(j || {}) };
  } catch {
    return { ok: false, error: 'Server unreachable' };
  }
}

/** SSE stream of monitor.js stdout. */
export function subscribeAgentStream(handlers = {}) {
  const es = new EventSource('/api/stream');
  const route = (type) => (ev) => {
    let data = null;
    try { data = JSON.parse(ev.data); } catch { data = { raw: ev.data }; }
    if (handlers[type]) handlers[type](data);
  };
  es.addEventListener('hello', route('hello'));
  es.addEventListener('out', route('out'));
  es.addEventListener('status', route('status'));
  es.addEventListener('run_dir', route('runDir'));
  es.onerror = handlers.error || (() => {});
  return () => es.close();
}

export function unique(arr) {
  return [...new Set(arr)];
}

export function extractTitle(aria) {
  if (!aria) return '(unknown)';
  const m = aria.match(/heading "([^"]+)"\s*\[level=1\]/);
  return m ? m[1] : (aria.split('\n')[0]?.replace(/^-\s*/, '').slice(0, 80) || '(unknown)');
}

/** ── Dataset Learning (src/dataset-learning-v2/http.js) ────────── */

const DL2 = '/api/dataset-learning-v2';

export function fetchDatasetLearningV2Projects() {
  return requestJson(`${DL2}/projects`);
}

export function createDatasetLearningV2Project(body) {
  return postJson(`${DL2}/projects`, body);
}

/** Full status: { project, epochs, taxonomy, taxonomyEpoch, rows, rowHistory, scorecards, log }. */
export function fetchDatasetLearningV2Project(id) {
  return requestJson(`${DL2}/projects/${encodeURIComponent(id)}`);
}

export function uploadDatasetV2Csv(projectId, csvText) {
  return postJson(`${DL2}/projects/${encodeURIComponent(projectId)}/upload`, { csvText });
}

export function configureDatasetV2Project(projectId, body) {
  return postJson(`${DL2}/projects/${encodeURIComponent(projectId)}/configure`, body);
}

export function startDatasetLearningV2(projectId, numEpochs) {
  return postJson(`${DL2}/projects/${encodeURIComponent(projectId)}/start`, { numEpochs });
}

/** ── Synthetic Data (src/synthetic-data/http.js) ──────────────── */

export function fetchSyntheticRuns() {
  return requestJson('/api/synthetic/runs');
}

export function createSyntheticRun(body) {
  return postJson('/api/synthetic/create', body);
}

export function fetchSyntheticRun(name) {
  return requestJson(`/api/synthetic/runs/${encodeURIComponent(name)}`);
}

export function fetchSyntheticProgress(name) {
  return requestJson(`/api/synthetic/runs/${encodeURIComponent(name)}/progress`);
}

export function fetchSyntheticStatus(name) {
  return requestJson(`/api/synthetic/runs/${encodeURIComponent(name)}/status`);
}

export function proposeSyntheticFactors(name, seedFactors) {
  return postJson(`/api/synthetic/runs/${encodeURIComponent(name)}/propose-factors`, { seedFactors });
}

export function approveSyntheticFactors(name, factors) {
  return postJson(`/api/synthetic/runs/${encodeURIComponent(name)}/approve-factors`, { factors });
}

export function fetchSyntheticPreview(name) {
  return requestJson(`/api/synthetic/runs/${encodeURIComponent(name)}/preview`);
}

export function stopSyntheticRun(name) {
  return postJson(`/api/synthetic/runs/${encodeURIComponent(name)}/stop`, {});
}

export function resumeSyntheticRun(name) {
  return postJson(`/api/synthetic/runs/${encodeURIComponent(name)}/resume`, {});
}

export function syntheticDownloadUrl(name) {
  return `/api/synthetic/runs/${encodeURIComponent(name)}/download`;
}

export function renameSyntheticRun(name, newName) {
  return patchJson(`/api/synthetic/runs/${encodeURIComponent(name)}`, { newName });
}

export function deleteSyntheticRun(name) {
  return deleteJson(`/api/synthetic/runs/${encodeURIComponent(name)}`);
}
