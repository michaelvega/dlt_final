import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import Panel from '../components/Panel.jsx';
import { EscalationBadge } from '../components/Badge.jsx';
import Stat from '../components/Stat.jsx';
import ChatSidebar from '../components/ChatSidebar.jsx';
import {
  fetchMetrics,
  fetchSteps,
  fetchThoughts,
  fetchPlaybook,
  fetchLog,
  unique,
  extractTitle,
} from '../api.js';

const TABS = [
  { id: 'live', label: 'Live' },
  { id: 'diag', label: 'Advanced Diagnostics' },
];

/**
 * Live per-run dashboard — a GPT-Work / CoWork style browser view with a side
 * chat, plus a single "Advanced Diagnostics" tab for the deep-inspection data.
 * Works inline (dir prop from Master) or as a route (/run/:dir). Polls ~2s.
 */
export default function RunDashboard({ dir: dirProp }) {
  const { dir: dirParam } = useParams();
  const dir = dirProp || dirParam;

  const [tab, setTab] = useState('live');
  const [metrics, setMetrics] = useState(null);
  const [steps, setSteps] = useState([]);
  const [thoughts, setThoughts] = useState([]);
  const [playbook, setPlaybook] = useState('');
  const [log, setLog] = useState('');

  useEffect(() => {
    if (!dir) return;
    let cancelled = false;

    const load = async () => {
      const [m, s, t, p, l] = await Promise.all([
        fetchMetrics(dir),
        fetchSteps(dir),
        fetchThoughts(dir),
        fetchPlaybook(dir),
        fetchLog(dir),
      ]);
      if (cancelled) return;
      setMetrics(m);
      setSteps(s);
      setThoughts(t);
      setPlaybook(p);
      setLog(l);
    };

    setMetrics(null);
    setSteps([]);
    setThoughts([]);
    setPlaybook('');
    setLog('');
    setTab('live');

    load();
    const id = setInterval(load, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [dir]);

  if (!dir) {
    return (
      <div className="panel">
        <p className="empty">No run selected</p>
      </div>
    );
  }

  const lastStep = steps[steps.length - 1];
  const hasAria = !!(lastStep && lastStep.aria);
  const lastAria = hasAria ? lastStep.aria : '(no snapshot yet)';
  const pageTitle = extractTitle(lastAria);
  const currentUrl = lastStep?.url || '(unknown)';

  const lastScreenshot = [...steps].reverse().find(s => s.screenshot)?.screenshot || '';
  const lastThoughts = thoughts.slice(-8).reverse();
  const urlHistory = unique(steps.filter(s => s.url).map(s => s.url).reverse()).slice(0, 10);
  const countMatched = steps.filter(s => s.matched === true).length;
  const recentSteps = steps.slice(-40).reverse();

  return (
    <div className="run-page">
      {/* Header — run identity + stats */}
      <div className="run-header">
        <div className="run-title">
          <span className="run-title-label">Task</span>
          <span className="run-title-text">{metrics?.task || '—'}</span>
        </div>
        <div className="run-stats">
          <Stat label="Step">{lastStep?.step || 0}</Stat>
          <Stat label="Actions">{metrics?.actions || 0}</Stat>
          <Stat label="Surprises">{metrics?.surprises || 0}</Stat>
          <Stat label="Matches">{countMatched}/{steps.length}</Stat>
          <EscalationBadge tier={metrics?.escalation_tier || 0} />
        </div>
      </div>

      {/* Tab bar — Live + Advanced Diagnostics only */}
      <div className="run-tabs">
        {TABS.map(t => (
          <button
            key={t.id}
            className={'run-tab' + (tab === t.id ? ' active' : '')}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Live — browser viewport + action log (playbook) | side chat */}
      {tab === 'live' && (
        <div className="live-layout">
          <div className="live-main">
            <Panel title="Browser">
              {lastScreenshot ? (
                <img src={`/runs/${dir}/media/screenshots/${lastScreenshot}`} alt="screenshot" />
              ) : (
                <p className="empty">No screenshots yet</p>
              )}
            </Panel>

            <div className="terminal">
              <div className="terminal-header">
                <span className="terminal-dot" />
                <span className="terminal-title">Action Log</span>
              </div>
              <div className="terminal-body">
                {recentSteps.length ? (
                  recentSteps.map(s => (
                    <div key={s.step} className={'term-line ' + (s.matched ? 'ok' : 'fail')}>
                      <span className="term-step">[{s.step}]</span>
                      <span className="term-action">{s.action}</span>
                      {s.expect ? <span className="term-expect">expect: "{s.expect.slice(0, 60)}"</span> : null}
                      <span className="term-status">{s.matched ? '✓' : '✗'}</span>
                    </div>
                  ))
                ) : (
                  <p className="empty">No actions yet</p>
                )}
              </div>
            </div>

            <div className="terminal">
              <div className="terminal-header">
                <span className="terminal-dot" />
                <span className="terminal-title">Playbook</span>
              </div>
              <div className="playbook-body">
                {playbook ? <pre>{playbook.slice(-6000)}</pre> : <p className="empty">Empty</p>}
              </div>
            </div>
          </div>

          <div className="live-side">
            <ChatSidebar dir={dir} />
          </div>
        </div>
      )}

      {/* Advanced Diagnostics — stacked deep-inspection boxes */}
      {tab === 'diag' && (
        <div className="diag-stack">
          <Panel title={`ARIA Snapshot (step ${lastStep?.step || 0})`}>
            {hasAria ? <pre>{lastAria}</pre> : <p className="empty">(no snapshot yet)</p>}
          </Panel>

          <Panel title="Page Stream">
            <div className="url-entry"><strong>{pageTitle}</strong></div>
            <div className="url-entry current">{currentUrl.slice(0, 120)}</div>
            <div className="subhead">Navigation history</div>
            {urlHistory.length ? (
              urlHistory.map((u, i) => (
                <div key={u} className={'url-entry' + (i === 0 ? ' current' : '')}>
                  {i === 0 ? '● ' : '  '}{u.slice(0, 90)}
                </div>
              ))
            ) : (
              <p className="empty">No navigations yet</p>
            )}
          </Panel>

          <Panel title="Agent Thoughts">
            {lastThoughts.length ? (
              lastThoughts.map((t, i) => (
                <div key={i} className="thought">
                  <div className="label">#{t.invocation} — {t.action}</div>
                  <div className="text">{t.thought}</div>
                </div>
              ))
            ) : (
              <p className="empty">No thoughts yet</p>
            )}
          </Panel>

          <Panel title="Playbook (per-run)">
            {playbook ? <pre>{playbook}</pre> : <p className="empty">Empty</p>}
          </Panel>

          <Panel title="log.txt">
            {log ? <pre>{log}</pre> : <p className="empty">No log yet</p>}
          </Panel>
        </div>
      )}
    </div>
  );
}
