import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import RunDashboard from './RunDashboard.jsx';
import { fetchRunIndex, fetchAgentStatus, runMonitor, deleteRun, fetchGlobalTaxonomy } from '../api.js';

/** Last path segment of a run directory path, e.g. "run-2026-09-02-01-24-00". */
function basename(p) {
  return (p || '').split('/').filter(Boolean).pop() || '';
}

/** Format `run-YYYY-MM-DD-HH-MM-SS` → `YYYY-MM-DD HH:MM:SS`. */
function formatTime(dir) {
  const m = (dir || '').match(/^run-(\d{4}-\d{2}-\d{2})-(\d{2}-\d{2}-\d{2})$/);
  if (!m) return dir || '';
  return `${m[1]} ${m[2].replace(/-/g, ':')}`;
}

/** Poll /api/status until the run directory advances to a new value. */
async function waitForNewRunDir(prevDir, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await fetchAgentStatus();
    const dir = s?.currentRunDir || '';
    if (dir && dir !== prevDir) return basename(dir);
    await new Promise((r) => setTimeout(r, 300));
  }
  return '';
}

/**
 * Agent — browser agent, merged: task launcher + recent runs + run dashboard +
 * global taxonomy, in one view.
 */
export default function Agent() {
  const navigate = useNavigate();
  const { dir: dirParam } = useParams();

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recent, setRecent] = useState([]);
  const [selectedDir, setSelectedDir] = useState(dirParam || null);
  const [flags, setFlags] = useState({ headless: false, actionCap: '', costCap: '' });
  const [taxonomy, setTaxonomy] = useState('');
  const [showTaxonomy, setShowTaxonomy] = useState(false);

  const load = useCallback(async () => {
    setRecent(await fetchRunIndex());
    const t = await fetchGlobalTaxonomy();
    if (t) setTaxonomy(t);
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 10000);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (dirParam) setSelectedDir(dirParam);
  }, [dirParam]);

  const send = async () => {
    const task = input.trim();
    if (!task || busy) return;
    setBusy(true);
    setError('');

    const prevDir = (await fetchAgentStatus())?.currentRunDir || '';
    const res = await runMonitor(task, flags);
    if (!res.ok) {
      setError(res.error || 'Failed to launch');
      setBusy(false);
      return;
    }

    const dirName = res.alreadyRunning
      ? await waitForNewRunDir('')
      : await waitForNewRunDir(prevDir);

    if (dirName) {
      navigate('/run/' + dirName);
      setBusy(false);
    } else {
      setError('Timed out waiting for the run to start.');
      setBusy(false);
    }
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  const remove = async (e, dir) => {
    e.stopPropagation();
    await deleteRun(dir);
    if (selectedDir === dir) setSelectedDir(null);
    setRecent(await fetchRunIndex());
  };

  return (
    <div className="agent">
      <aside className="rail">
        <section className="rail-block">
          <h2 className="rail-title">Task</h2>
          <div className="composer">
            <textarea
              className="composer-input"
              placeholder="Describe a task — e.g. go to my Google Drive and summarize Lab5 (slides)"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              rows={4}
              autoFocus
            />
            <div className="flags">
              <label className="flag">
                <input type="checkbox" checked={flags.headless} onChange={(e) => setFlags({ ...flags, headless: e.target.checked })} />
                <span>headless</span>
              </label>
              <label className="flag">
                <span>cap</span>
                <input type="number" value={flags.actionCap} onChange={(e) => setFlags({ ...flags, actionCap: e.target.value })} placeholder="100" />
              </label>
              <label className="flag">
                <span>$cap</span>
                <input type="number" value={flags.costCap} onChange={(e) => setFlags({ ...flags, costCap: e.target.value })} placeholder="10" />
              </label>
            </div>
            <button className="btn btn-accent" onClick={send} disabled={!input.trim() || busy}>
              {busy ? 'Launching…' : 'Launch'}
            </button>
          </div>
          {error && <div className="agent-error">{error}</div>}
        </section>

        <section className="rail-block rail-block-grow">
          <h2 className="rail-title">Runs</h2>
          {recent.length === 0 ? (
            <div className="empty">No runs yet — launch a task above.</div>
          ) : (
            <div className="run-list">
              {recent.map((r) => (
                <div
                  key={r.dir}
                  className={'run-item' + (r.dir === selectedDir ? ' active' : '')}
                  onClick={() => { setSelectedDir(r.dir); navigate('/run/' + r.dir); }}
                  title={r.task}
                >
                  <div className="run-item-top">
                    <strong>
                      <span className={'run-glyph ' + (r.stop_reason === 'task_complete' ? 'ok' : 'fail')}>
                        {r.stop_reason === 'task_complete' ? '✓' : r.stop_reason === 'running' ? '●' : '✗'}
                      </span>
                      <span className="time">{formatTime(r.dir)}</span>
                    </strong>
                    <button className="run-delete" title="Delete run" onClick={(e) => remove(e, r.dir)}>✕</button>
                  </div>
                  <span className="stats">{r.actions} steps · ${(r.cost_usd || 0).toFixed(2)}</span>
                  <span className="task">{(r.task || '').slice(0, 80)}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rail-block">
          <button className="rail-toggle" onClick={() => setShowTaxonomy(!showTaxonomy)}>
            <span className="rail-title">Taxonomy</span>
            <span className="rail-toggle-mark">{showTaxonomy ? '−' : '+'}</span>
          </button>
          {showTaxonomy && (
            <pre className="taxonomy-pre">{taxonomy ? taxonomy.slice(0, 4000) : '(empty)'}</pre>
          )}
        </section>
      </aside>

      <section className="agent-main">
        {selectedDir ? (
          <RunDashboard dir={selectedDir} />
        ) : (
          <div className="empty-state">
            <p className="eyebrow">Procept Foundry</p>
            <h1>Agent<span className="h1-dot">.</span></h1>
            <p className="empty-state-sub">Describe a task in the launcher to run it in the browser,<br />or select a previous run.</p>
          </div>
        )}
      </section>
    </div>
  );
}
