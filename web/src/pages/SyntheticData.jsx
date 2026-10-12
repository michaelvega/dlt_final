import { useCallback, useEffect, useState } from 'react';
import Panel from '../components/Panel.jsx';
import Stat from '../components/Stat.jsx';
import {
  fetchSyntheticRuns,
  createSyntheticRun,
  fetchSyntheticRun,
  fetchSyntheticProgress,
  proposeSyntheticFactors,
  approveSyntheticFactors,
  fetchSyntheticPreview,
  stopSyntheticRun,
  resumeSyntheticRun,
  syntheticDownloadUrl,
  renameSyntheticRun,
  deleteSyntheticRun,
} from '../api.js';

const PHASE_LABELS = {
  pending: 'Pending',
  building_taxonomy: 'Building taxonomy',
  formulating_strategies: 'Formulating strategies',
  generating: 'Generating data',
  decontamination: 'Decontaminating',
  done: 'Done',
  runaway: 'Runaway (aborted)',
  failed: 'Failed',
};

const ACTIVE_PHASES = ['building_taxonomy', 'formulating_strategies', 'generating', 'decontamination'];

function emptyForm() {
  return {
    runName: '',
    mode: 'extend',
    categoryColumn: '',
    categoryValue: '',
    numSamples: 100,
    seedFactors: '',
    seedCsvText: '',
  };
}

export default function SyntheticData() {
  const [runs, setRuns] = useState([]);
  const [selected, setSelected] = useState(null);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [run, setRun] = useState(null);
  const [progress, setProgress] = useState(null);
  const [factors, setFactors] = useState(null);
  const [checked, setChecked] = useState({});
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  const refreshRuns = useCallback(async () => {
    const r = await fetchSyntheticRuns();
    if (r.ok) setRuns(r.runs || []);
  }, []);

  useEffect(() => {
    refreshRuns();
  }, [refreshRuns]);

  // Poll run detail + progress while a run is selected.
  useEffect(() => {
    if (!selected) return;
    let timer;
    const poll = async () => {
      const [ru, pr] = await Promise.all([fetchSyntheticRun(selected), fetchSyntheticProgress(selected)]);
      if (ru.ok) {
        setRun(ru);
        // Load persisted proposed factors (so they show after a reload).
        if (Array.isArray(ru.proposedFactors) && ru.proposedFactors.length) {
          setFactors((prev) => prev ?? ru.proposedFactors);
          setChecked((prev) => (Object.keys(prev).length ? prev : Object.fromEntries(ru.proposedFactors.map((f) => [f.name, true]))));
        }
      }
      if (pr.ok) setProgress(pr);
    };
    poll();
    timer = setInterval(poll, 2000);
    return () => clearInterval(timer);
  }, [selected]);

  const isActive = progress && (ACTIVE_PHASES.includes(progress.phase) || run?.status === 'running');

  const handleCreate = async () => {
    setError('');
    setBusy('create');
    const body = {
      runName: form.runName,
      mode: form.mode,
      categoryColumn: form.categoryColumn,
      categoryValue: form.categoryValue,
      numSamples: Number(form.numSamples) || 0,
      seedFactors: form.seedFactors.split(',').map((s) => s.trim()).filter(Boolean),
      seedCsvText: form.seedCsvText,
    };
    const r = await createSyntheticRun(body);
    if (r.ok) {
      setForm(emptyForm());
      setShowNew(false);
      await refreshRuns();
      setSelected(body.runName);
    } else {
      setError(r.error || 'Failed to create run');
    }
    setBusy('');
  };

  const handlePropose = async () => {
    setError('');
    setBusy('propose');
    const r = await proposeSyntheticFactors(selected, []);
    if (r.ok && Array.isArray(r.factors)) {
      setFactors(r.factors);
      setChecked(Object.fromEntries(r.factors.map((f) => [f.name, true])));
    } else {
      setError(r.error || 'Failed to propose factors');
    }
    setBusy('');
  };

  const handleApprove = async () => {
    setError('');
    setBusy('approve');
    const approved = (factors || []).filter((f) => checked[f.name]);
    const r = await approveSyntheticFactors(selected, approved);
    if (!r.ok) setError(r.error || 'Failed to start run');
    setBusy('');
  };

  const handlePreview = async () => {
    setBusy('preview');
    const r = await fetchSyntheticPreview(selected);
    if (r.ok) setPreview(r);
    setBusy('');
  };

  const handleStop = async () => {
    await stopSyntheticRun(selected);
  };

  const handleResume = async () => {
    setBusy('resume'); setError('');
    const r = await resumeSyntheticRun(selected);
    setBusy('');
    if (!r.ok) setError(r.error || 'Resume failed');
  };

  async function renameRun(name) {
    const n = window.prompt('New run name:', name);
    if (n == null || !n.trim() || n.trim() === name) return;
    setError('');
    const r = await renameSyntheticRun(name, n.trim());
    if (!r.ok) { setError(r.error || 'Rename failed'); return; }
    if (selected === name) setSelected(r.name);
    await refreshRuns();
  }

  async function removeRun(name) {
    if (!window.confirm('Delete this run?')) return;
    setError('');
    const r = await deleteSyntheticRun(name);
    if (!r.ok) { setError(r.error || 'Delete failed'); return; }
    if (selected === name) { setSelected(null); setRun(null); setProgress(null); setFactors(null); }
    await refreshRuns();
  }

  return (
    <div className="page">
      <div className="page-head">
        <p className="eyebrow">Data generation</p>
        <h1>Synthetic Data</h1>
        <p>Generate synthetic direct-message conversations for content-moderation training (taxonomy → strategies → generation → decontamination).</p>
      </div>

      {error && <div className="badge-fail" style={{ marginBottom: 12 }}>{error}</div>}

      <div className="grid">
        <Panel title="Runs">
          {runs.length === 0 && <p className="dim">No runs yet.</p>}
          <ul className="run-list">
            {runs.map((r) => (
              <li key={r.name} className={r.name === selected ? 'active' : ''}>
                <button className="link" onClick={() => { setSelected(r.name); setFactors(null); setPreview(null); }}>
                  <strong>{r.name}</strong> — {r.dangerCategory}
                </button>
                <span className="badge">{(PHASE_LABELS[r.phase] || r.phase) + ' · ' + r.done + '/' + r.total}</span>
                <button className="link" onClick={() => renameRun(r.name)}>Rename</button>
                <button className="link" onClick={() => removeRun(r.name)}>Delete</button>
              </li>
            ))}
          </ul>
          <button className="btn" onClick={() => setShowNew(!showNew)}>{showNew ? 'Cancel' : 'New run'}</button>
        </Panel>

        {showNew && (
          <Panel title="New run" wide>
            <div className="form-grid">
              <label>Name <input value={form.runName} onChange={(e) => setForm({ ...form, runName: e.target.value })} placeholder="my_run" /></label>
              <label>Mode
                <select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })}>
                  <option value="extend">Extend a category</option>
                  <option value="free">Free form (whole dataset)</option>
                </select>
              </label>
              <label># samples <input type="number" value={form.numSamples} onChange={(e) => setForm({ ...form, numSamples: e.target.value })} /></label>
              <label>Seed factors (comma-separated) <input value={form.seedFactors} onChange={(e) => setForm({ ...form, seedFactors: e.target.value })} placeholder="register, audience" /></label>
            </div>
            {form.mode === 'extend' && (
              <div className="form-grid">
                <label>Category column <input value={form.categoryColumn} onChange={(e) => setForm({ ...form, categoryColumn: e.target.value })} placeholder="e.g. threat_vector_type" /></label>
                <label>Category value <input value={form.categoryValue} onChange={(e) => setForm({ ...form, categoryValue: e.target.value })} placeholder="e.g. porn" /></label>
              </div>
            )}
            <label>Seed dataset CSV <textarea rows={5} value={form.seedCsvText} onChange={(e) => setForm({ ...form, seedCsvText: e.target.value })} placeholder="Paste your CSV (a text column +, for extend mode, the category column)." /></label>
            <button className="btn" onClick={handleCreate} disabled={!!busy}>{busy === 'create' ? 'Creating…' : 'Create'}</button>
          </Panel>
        )}

        {selected && (
          <Panel title={`Run: ${selected}`} wide>
            <div className="stat-row">
              <Stat label="Status">{run?.status || '…'}</Stat>
              <Stat label="Phase">{progress ? (PHASE_LABELS[progress.phase] || progress.phase) : '…'}</Stat>
              <Stat label="Progress">{progress ? `${progress.done} / ${progress.total}` : '…'}</Stat>
              <Stat label="Category">{run?.dangerCategory || '…'}</Stat>
            </div>

            {!factors && (
              <div className="action-row">
                <button className="btn" onClick={handlePropose} disabled={!!busy || isActive}>{busy === 'propose' ? 'Proposing…' : 'Propose factors'}</button>
                {isActive && <button className="btn warn" onClick={handleStop}>Stop</button>}
              </div>
            )}

            {factors && (
              <div className="factor-list">
                <h3>Review factors</h3>
                {factors.map((f) => (
                  <label key={f.name} className="factor-item">
                    <input type="checkbox" checked={!!checked[f.name]} onChange={(e) => setChecked({ ...checked, [f.name]: e.target.checked })} />
                    <span><strong>{f.name}</strong>{f.description && <em> — {f.description}</em>}</span>
                    <span className="dim">{f.source} · {f.rationale}</span>
                  </label>
                ))}
                <div className="action-row">
                  <button className="btn" onClick={handleApprove} disabled={!!busy || isActive}>{busy === 'approve' ? 'Starting…' : 'Approve & run'}</button>
                  {!isActive && ['failed', 'cancelled'].includes(run?.status) && (
                    <button className="btn" onClick={handleResume} disabled={!!busy}>{busy === 'resume' ? 'Resuming…' : 'Resume run'}</button>
                  )}
                </div>
              </div>
            )}

            {run?.hasTaxonomies && (
              <div className="action-row">
                <button className="btn" onClick={handlePreview} disabled={!!busy}>{busy === 'preview' ? 'Loading…' : 'Preview generated data'}</button>
                <a className="btn" href={syntheticDownloadUrl(selected)} download>Download CSV</a>
              </div>
            )}

            {preview && (preview.rows.length === 0 ? (
              <p className="empty">No generated data yet — it appears once generation finishes.</p>
            ) : (
              <div className="table-scroll">
                <table className="catalog-table">
                  <thead><tr>{(preview.header || ['conversation_id', 'conversation_transcript', 'label']).map((h) => <th key={h}>{h}</th>)}</tr></thead>
                  <tbody>
                    {preview.rows.map((r, i) => (
                      <tr key={i}>
                        {(preview.header || ['conversation_id', 'conversation_transcript', 'label']).map((h) => <td key={h}>{String(r[h] ?? '').slice(0, 200)}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="dim">{preview.rows.length} of {preview.total} rows shown</p>
              </div>
            ))}
          </Panel>
        )}
      </div>
    </div>
  );
}
