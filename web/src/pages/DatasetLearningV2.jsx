import { useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchDatasetLearningV2Projects,
  createDatasetLearningV2Project,
  fetchDatasetLearningV2Project,
  uploadDatasetV2Csv,
  configureDatasetV2Project,
  startDatasetLearningV2,
} from '../api.js';

/** Metric name for the y-axis: accuracy (closed) or continuous accuracy (open). */
function metricOf(project) {
  return project?.open_ended ? 'continuousAccuracy' : 'accuracy';
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Simple SVG line chart of one metric per epoch. */
function LineChart({ points, height = 200 }) {
  const W = 640;
  const H = height;
  const PAD = 30;
  const values = (points || []).map((p) => p.value);
  if (values.length === 0) {
    return <div className="dl-chart"><div className="dl-hint">No epochs yet — start a run to plot the metric.</div></div>;
  }
  const max = Math.max(1, ...values);
  const min = Math.min(0, ...values);
  const range = max - min || 1;
  const stepX = values.length > 1 ? (W - PAD * 2) / (values.length - 1) : 0;
  const x = (i) => PAD + i * stepX;
  const y = (v) => H - PAD - ((v - min) / range) * (H - PAD * 2);
  const path = values.map((v, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <div className="dl-chart">
      <svg width="100%" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ maxHeight: height }}>
        <line x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} stroke="var(--line, #333)" strokeWidth="1" />
        <line x1={PAD} y1={PAD} x2={PAD} y2={H - PAD} stroke="var(--line, #333)" strokeWidth="1" />
        <path d={path} fill="none" stroke="var(--accent, #6cf)" strokeWidth="2" />
        {values.map((v, i) => (
          <circle key={i} cx={x(i)} cy={y(v)} r="3" fill="var(--accent, #6cf)" />
        ))}
      </svg>
      <div className="dl-legend">
        <span className="dl-legend-item">min {min.toFixed(2)}</span>
        <span className="dl-legend-item">max {max.toFixed(2)}</span>
      </div>
    </div>
  );
}

function EditBadge({ edit }) {
  if (!edit || typeof edit !== 'object') return null;
  if (edit.op === 'append') return <span className="badge badge-ok">append</span>;
  if (edit.op === 'edit') return <span className="badge">edit #{edit.rule_id}</span>;
  if (edit.op === 'combine') return <span className="badge">combine [{String(edit.rule_ids).slice(0, 20)}]</span>;
  return null;
}

const EMPTY_FORM = {
  title: '',
  system_prompt: 'Answer the question accurately.\nQuestion: {{problem}}',
  output_format: '{"answer": "a short free-form answer"}',
  golden_column: '',
  rubric_mode: 'per_row',
  rubric_column: 'answer',
  open_ended: true,
  rubric_json: '',
  holdout_pct: '0.2',
  edit_budget: '3',
  max_new_meta: '2',
  max_edits_meta: '3',
  min_citations: '5',
};

export default function DatasetLearningV2() {
  const [projects, setProjects] = useState([]);
  const [projectId, setProjectId] = useState('');
  const [status, setStatus] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [csvText, setCsvText] = useState('');
  const [numEpochs, setNumEpochs] = useState('2');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [drag, setDrag] = useState(false);

  // carousel state
  const [rowIdx, setRowIdx] = useState(0);
  const [epochIdx, setEpochIdx] = useState(0);
  const [fromEpoch, setFromEpoch] = useState(1);
  const [toEpoch, setToEpoch] = useState(9999);

  const pollRef = useRef(null);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const setChecked = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.checked }));

  async function refreshProjects() {
    const res = await fetchDatasetLearningV2Projects();
    if (res.ok) setProjects(res.projects || []);
  }

  async function loadProject(id) {
    if (!id) return;
    const res = await fetchDatasetLearningV2Project(id);
    if (res.ok) {
      setStatus(res);
      const epochs = res.epochs || [];
      if (epochs.length > 0) setToEpoch(epochs[epochs.length - 1].epoch);
    } else {
      setError(res.error || 'failed to load project');
    }
  }

  useEffect(() => {
    refreshProjects();
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, []);

  // Poll the selected project for progress.
  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (!projectId) return;
    loadProject(projectId);
    pollRef.current = setInterval(() => loadProject(projectId), 3000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [projectId]);

  async function createProject() {
    setBusy('Creating project…');
    setError('');
    const body = {
      title: form.title || 'untitled',
      system_prompt: form.system_prompt,
      output_format: form.output_format,
      golden_column: form.golden_column || null,
      rubric_mode: form.rubric_mode,
      rubric_column: form.rubric_column || null,
      open_ended: form.open_ended ? 1 : 0,
      rubric_json: form.rubric_json || null,
      holdout_pct: num(form.holdout_pct, 0.2),
      edit_budget: num(form.edit_budget, 3),
      max_new_meta: num(form.max_new_meta, 2),
      max_edits_meta: num(form.max_edits_meta, 3),
      min_citations: num(form.min_citations, 5),
    };
    const res = await createDatasetLearningV2Project(body);
    if (res.ok) {
      setProjectId(res.project.id);
      setCsvText('');
      await refreshProjects();
      setBusy('');
    } else {
      setError(res.error || 'create failed');
      setBusy('');
    }
  }

  async function upload() {
    if (!projectId) return;
    setBusy('Uploading CSV…');
    const res = await uploadDatasetV2Csv(projectId, csvText);
    setBusy('');
    if (!res.ok) setError(res.error || 'upload failed');
    else await loadProject(projectId);
  }

  async function startRun() {
    if (!projectId) return;
    setBusy('Starting run…');
    const res = await startDatasetLearningV2(projectId, num(numEpochs, 1));
    setBusy('');
    if (!res.ok) setError(res.error || 'start failed');
    else await loadProject(projectId);
  }

  function onDrop(e) {
    e.preventDefault();
    setDrag(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setCsvText(String(reader.result ?? ''));
    reader.readAsText(file);
  }

  const project = status?.project;
  const metricName = metricOf(project);
  const chartPoints = useMemo(() => {
    return (status?.epochs || []).map((e) => ({ label: e.epoch, value: e.metrics?.[metricName] ?? 0 }));
  }, [status, metricName]);

  const rows = status?.rows || [];
  const row = rows[rowIdx];
  const rowHistory = row ? (status?.rowHistory?.[row.id] || []) : [];
  const filteredHistory = rowHistory.filter((h) => h.epoch >= fromEpoch && h.epoch <= toEpoch);

  const epochs = status?.epochs || [];
  const epoch = epochs[epochIdx];

  const logRef = useRef(null);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [status?.log]);

  return (
    <div className="dl-layout">
      <div className="dl-sidebar">
        <h3 className="dl-project-banner-title">Dataset Learning</h3>

        <div className="dl-field">
          <label className="dl-field-label">Project</label>
          <select className="dl-select" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">— new project —</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.title || p.id.slice(0, 8)}</option>)}
          </select>
        </div>

        <div className="dl-field">
          <label className="dl-field-label">Title</label>
          <input className="dl-input" value={form.title} onChange={set('title')} placeholder="frontier-science-test" />
        </div>

        <div className="dl-field">
          <label className="dl-field-label">System prompt (<code>{'{{var}}'}</code> templated per row)</label>
          <textarea className="dl-input" rows={4} value={form.system_prompt} onChange={set('system_prompt')} />
          <p className="dl-hint">Only <code>{'{{column}}'}</code> placeholders you mention are substituted from each row.</p>
        </div>

        <div className="dl-field">
          <label className="dl-field-label">Output format (self-describing JSON)</label>
          <textarea className="dl-input" rows={3} value={form.output_format} onChange={set('output_format')} />
          <p className="dl-hint">Postpended to the system prompt; e.g. {'{"answer":"only A/B/C/D"}'}.</p>
        </div>

        <div className="dl-field">
          <label className="dl-field-label">
            <input type="checkbox" className="dl-check" checked={form.open_ended} onChange={setChecked('open_ended')} />
            {' '}Open-ended (rubric graded)
          </label>
        </div>

        {!form.open_ended && (
          <div className="dl-field">
            <label className="dl-field-label">Golden answer column</label>
            <input className="dl-input" value={form.golden_column} onChange={set('golden_column')} placeholder="answer" />
          </div>
        )}

        {form.open_ended && (
          <>
            <div className="dl-field">
              <label className="dl-field-label">Rubric mode</label>
              <select className="dl-select" value={form.rubric_mode} onChange={set('rubric_mode')}>
                <option value="per_row">one rubric per row (rubric column)</option>
                <option value="global">one global rubric</option>
              </select>
            </div>
            {form.rubric_mode === 'per_row' ? (
              <div className="dl-field">
                <label className="dl-field-label">Rubric column</label>
                <input className="dl-input" value={form.rubric_column} onChange={set('rubric_column')} placeholder="answer" />
              </div>
            ) : (
              <div className="dl-field">
                <label className="dl-field-label">Global rubric (raw — overseer standardizes)</label>
                <textarea className="dl-input" rows={4} value={form.rubric_json} onChange={set('rubric_json')} />
              </div>
            )}
          </>
        )}

        <div className="dl-field">
          <label className="dl-field-label">Holdout % / edit budget / meta new / meta edits / min citations</label>
          <div className="dl-row">
            <input className="dl-input dl-input-id" value={form.holdout_pct} onChange={set('holdout_pct')} />
            <input className="dl-input dl-input-id" value={form.edit_budget} onChange={set('edit_budget')} />
            <input className="dl-input dl-input-id" value={form.max_new_meta} onChange={set('max_new_meta')} />
            <input className="dl-input dl-input-id" value={form.max_edits_meta} onChange={set('max_edits_meta')} />
            <input className="dl-input dl-input-id" value={form.min_citations} onChange={set('min_citations')} />
          </div>
          <p className="dl-hint">holdout% · editBudget · metaNew · metaEdits · minCitations</p>
        </div>

        <button className="dl-btn" onClick={createProject} disabled={!!busy}>
          {projectId ? 'Update project' : 'Create project'}
        </button>

        {projectId && (
          <div className="dl-field" style={{ marginTop: 12 }}>
            <label className="dl-field-label">CSV (drag-drop or paste)</label>
            <textarea
              className="dl-input"
              rows={6}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
              onDragLeave={() => setDrag(false)}
              onDrop={onDrop}
              placeholder="question,rubric&#10;&quot;What is a mammal?&quot;,&quot;Points: 1, Item: …&quot;"
              style={drag ? { outline: '2px solid var(--accent, #6cf)' } : undefined}
            />
            <div className="dl-actions">
              <button className="dl-btn" onClick={upload} disabled={!!busy}>Upload CSV</button>
              <div className="dl-actions">
                <input className="dl-input dl-input-id" value={numEpochs} onChange={(e) => setNumEpochs(e.target.value)} />
                <button className="dl-btn" onClick={startRun} disabled={!!busy}>Start {numEpochs} epoch(s)</button>
              </div>
            </div>
          </div>
        )}

        {busy && <div className="dl-progress"><div className="dl-progress-fill" style={{ width: '100%' }} /></div>}
        {error && <div className="dl-error">{error}</div>}
      </div>

      <div className="dl-content">
        {project && (
          <div className="dl-project-banner">
            <div className="dl-project-banner-item"><strong>{project.title}</strong></div>
            <div className="dl-project-banner-item">{project.open_ended ? 'open-ended' : 'closed'}</div>
            <div className="dl-project-banner-item">{project.rubric_mode === 'per_row' ? `per-row rubric (${project.rubric_column})` : 'global rubric'}</div>
            <div className="dl-project-banner-item">{rows.length} rows</div>
            <div className="dl-project-banner-item">metric: {metricName}</div>
          </div>
        )}

        <div className="dl-chart-title">Accuracy across epochs ({metricName})</div>
        <LineChart points={chartPoints} />

        <div className="dl-chart-title">Taxonomy ({status?.taxonomy?.length ?? 0} rule(s), accepted epoch {status?.taxonomyEpoch ?? 0})</div>
        <div className="dl-policy">
          {(status?.taxonomy || []).length === 0 ? (
            <div className="dl-hint">(empty — rules are learned from wrong rows each epoch)</div>
          ) : (
            (status?.taxonomy || []).map((r) => <div key={r.rule_id}><strong>{r.rule_id}.</strong> {r.text}</div>)
          )}
        </div>

        {/* Row history carousel */}
        <div className="dl-chart-title">Row history</div>
        {rows.length === 0 ? (
          <div className="dl-hint">Upload a CSV to inspect per-row history.</div>
        ) : (
          <div>
            <div className="dl-actions">
              <button className="dl-btn dl-btn-sm" onClick={() => setRowIdx((rowIdx - 1 + rows.length) % rows.length)}>←</button>
              <span className="dl-statusline">row {rowIdx + 1}/{rows.length}</span>
              <button className="dl-btn dl-btn-sm" onClick={() => setRowIdx((rowIdx + 1) % rows.length)}>→</button>
              <label className="dl-field-label">from epoch</label>
              <input className="dl-input dl-input-id" value={fromEpoch} onChange={(e) => setFromEpoch(num(e.target.value, 1))} />
              <label className="dl-field-label">to epoch</label>
              <input className="dl-input dl-input-id" value={toEpoch === 9999 ? '' : toEpoch} onChange={(e) => setToEpoch(num(e.target.value, 9999))} placeholder="∞" />
            </div>
            <div className="dl-policy" style={{ maxHeight: 260, overflowY: 'auto' }}>
              <div className="dl-hint">{String(row?.payload?.[Object.keys(row?.payload || {})[0]] ?? '').slice(0, 300)}</div>
              {filteredHistory.length === 0 ? (
                <div className="dl-hint">(no history in this epoch range)</div>
              ) : (
                filteredHistory.map((h) => {
                  const ok = h.correct != null ? h.correct : h.continuous_correct;
                  return (
                    <div key={h.epoch} style={{ marginTop: 8 }}>
                      <div>
                        <span className={'badge ' + (ok ? 'badge-ok' : 'badge-fail')}>epoch {h.epoch}</span>{' '}
                        <span className="dl-hint">score {h.score}/{h.total} · cited [{h.cited_rules.join(',')}] · wrong_before {h.wrong_count_before}</span>
                      </div>
                      <div className="dl-hint">answer: {String(h.answer ?? '').slice(0, 240)}</div>
                      {h.diagnosis && <div className="dl-hint">diagnosis: {String(h.diagnosis).slice(0, 240)}</div>}
                      {h.dock && Array.isArray(h.dock) && h.dock.length > 0 && (
                        <div className="dl-hint">dock: {h.dock.map((d) => `${d.criterion} -${d.points}`).join(', ')}</div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Epoch / meta carousel */}
        <div className="dl-chart-title">Epoch + meta changes</div>
        {epochs.length === 0 ? (
          <div className="dl-hint">Start a run to inspect per-epoch meta changes.</div>
        ) : (
          <div>
            <div className="dl-actions">
              <button className="dl-btn dl-btn-sm" onClick={() => setEpochIdx((epochIdx - 1 + epochs.length) % epochs.length)}>←</button>
              <span className="dl-statusline">epoch {epoch?.epoch} ({epochIdx + 1}/{epochs.length})</span>
              <button className="dl-btn dl-btn-sm" onClick={() => setEpochIdx((epochIdx + 1) % epochs.length)}>→</button>
              <span className={'badge ' + (epoch?.gate_passed ? 'badge-ok' : 'badge-fail')}>{epoch?.status}</span>
            </div>
            <div className="dl-policy" style={{ maxHeight: 260, overflowY: 'auto' }}>
              <div className="dl-hint">
                acc {num(epoch?.metrics?.accuracy, 0).toFixed(2)} · contAcc {num(epoch?.metrics?.continuousAccuracy, 0).toFixed(2)} ·
                repairs {epoch?.metrics?.repairs ?? 0} · regressions {epoch?.metrics?.regressions ?? 0}
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>meta reasoning</strong>
                <div className="dl-hint">{String(epoch?.meta_reasoning ?? '').slice(0, 400) || '(none)'}</div>
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>meta edits</strong>
                {(epoch?.meta_edits || []).length === 0 ? (
                  <div className="dl-hint">(none)</div>
                ) : (
                  (epoch?.meta_edits || []).map((edit, i) => (
                    <div key={i}><EditBadge edit={edit} /> <span className="dl-hint">{String(edit.text ?? '').slice(0, 160)}</span></div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* Live log */}
        <div className="dl-chart-title">Live log</div>
        <div className="dl-policy" ref={logRef} style={{ maxHeight: 220, overflowY: 'auto', fontFamily: 'monospace', fontSize: 12 }}>
          {(status?.log || []).length === 0 ? (
            <div className="dl-hint">(no log yet)</div>
          ) : (
            (status?.log || []).map((entry, i) => (
              <div key={i}><span className="dim">[{entry.epoch}]</span> {entry.message}</div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
