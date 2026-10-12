/**
 * Live HTML dashboard — scrollable, 7 panels.
 * Status bar, ARIA tree, screenshot, page stream, agent thoughts, taxonomy, action log.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseLog } from './log-writer.js';

export function generateDashboard(runDir, state) {
  const logPath = path.join(runDir, "logs", "log.txt");
  const steps = fs.existsSync(logPath) ? parseLog(logPath) : [];
  const taxonomy = _readIfExists(path.join(runDir, "TAXONOMY.md"));
  const screenshots = _listScreenshots(runDir);
  const thoughts = _readThoughts(path.join(runDir, "logs", "transcript.jsonl"));
  const playbook = _readIfExists(path.join(runDir, "playbook.md"));

  const lastStep = steps[steps.length - 1];
  const lastAria = lastStep?.aria || '(no snapshot yet)';
  const lastScreenshot = screenshots[screenshots.length - 1] || '';
  const lastThoughts = thoughts.slice(-8).reverse();
  const currentUrl = lastStep?.url || '(unknown)';
  const pageTitle = _extractTitle(lastAria);

  // Page stream: recent URLs + titles
  const urlHistory = _unique(steps.filter(s => s.url).map(s => s.url).reverse()).slice(0, 10);

  const html = '<!doctype html>\n<meta charset="utf-8">\n' +
    '<title>Retrodict Browser — ' + _esc(state?.task || 'Run') + '</title>\n' +
    '<style>\n' +
    ':root{--bg:#1a1a2e;--surface:#16213e;--border:#0f3460;--text:#e0e0e0;--dim:#8892b0;--accent:#4a90d9;--ok:#5cb85c;--fail:#d9534f;--warn:#f0ad4e;--tier1:#f0ad4e;--tier2:#d9534f;font-family:system-ui,monospace}\n' +
    'body{margin:0;background:var(--bg);color:var(--text);min-height:100vh}\n' +
    '.grid{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;padding:10px}\n' +
    '.panel{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px;overflow:auto;max-height:70vh}\n' +
    '.panel h2{margin:0 0 6px;font-size:11px;color:var(--accent);text-transform:uppercase;letter-spacing:.5px;position:sticky;top:0;background:var(--surface);padding-bottom:4px;z-index:1}\n' +
    '.panel.wide{grid-column:1/4}\n' +
    '#status-bar{grid-column:1/4;display:flex;gap:14px;align-items:center;padding:8px 14px;background:var(--surface);border:1px solid var(--border);border-radius:8px;flex-wrap:wrap}\n' +
    '.stat{font-size:11px}.stat span{color:var(--dim)}.stat strong{color:var(--text)}\n' +
    '.badge{padding:2px 8px;border-radius:12px;font-size:10px;font-weight:600}\n' +
    '.badge-ok{background:var(--ok);color:#000}.badge-fail{background:var(--fail);color:#fff}.badge-tier1{background:var(--tier1);color:#000}.badge-tier2{background:var(--tier2);color:#fff}\n' +
    'pre{margin:0;white-space:pre-wrap;font-size:10px;line-height:1.3}\n' +
    'img{max-width:100%;border-radius:4px;border:1px solid var(--border)}\n' +
    '.step-row{padding:3px 0;border-bottom:1px solid var(--border);font-size:10px}\n' +
    '.step-row.match-true{border-left:3px solid var(--ok);padding-left:7px}\n' +
    '.step-row.match-false{border-left:3px solid var(--fail);padding-left:7px}\n' +
    '.thought{padding:3px 0;border-bottom:1px solid var(--border);font-size:10px}\n' +
    '.thought .label{color:var(--accent);font-weight:600}\n' +
    '.thought .text{color:var(--dim);margin-top:1px}\n' +
    '.url-entry{font-size:10px;padding:2px 0;border-bottom:1px solid var(--border);word-break:break-all}\n' +
    '.url-entry.current{color:var(--accent)}\n' +
    '.empty{color:var(--dim);font-style:italic;font-size:10px;padding:6px}\n' +
    '@media(prefers-color-scheme:light){:root{--bg:#f5f5f5;--surface:#fff;--border:#ddd;--text:#333;--dim:#888}}\n' +
    '</style>\n' +
    '<div class="grid">\n' +

    // Status bar
    '<div id="status-bar">' +
    '<div class="stat"><span>Task:</span> <strong>' + _esc(state?.task || '—') + '</strong></div>' +
    '<div class="stat"><span>Step:</span> <strong>' + (state?.stepNo || 0) + '</strong></div>' +
    '<div class="stat"><span>Actions:</span> <strong>' + (state?.actionsTaken || 0) + '</strong></div>' +
    '<div class="stat"><span>Surprises:</span> <strong>' + (state?.surprises || 0) + '</strong></div>' +
    '<div class="stat"><span>Failed:</span> <strong>' + (state?.failedPlans || 0) + '</strong> / <strong>' + (state?.consecutiveFails || 0) + '</strong></div>' +
    '<div><span class="badge ' + (state?.escalationTier === 0 ? 'badge-ok' : state?.escalationTier === 1 ? 'badge-tier1' : 'badge-tier2') + '">Tier ' + (state?.escalationTier || 0) + '</span></div>' +
    '</div>\n' +

    // Row 1: ARIA + Screenshot + Page Stream
    '<div class="panel" id="aria-panel"><h2>ARIA Snapshot (step ' + (lastStep?.step || 0) + ')</h2><pre>' + _esc(lastAria) + '</pre></div>\n' +

    '<div class="panel" id="screenshot-panel"><h2>Latest Screenshot</h2>' +
    (lastScreenshot ? '<img src="media/screenshots/' + _esc(lastScreenshot) + '" alt="screenshot">' : '<p class="empty">No screenshots yet</p>') +
    '</div>\n' +

    '<div class="panel" id="stream-panel"><h2>Page Stream</h2>' +
    '<div style="font-size:10px;margin-bottom:4px"><span style="color:var(--dim)">📍 Title:</span> <strong>' + _esc(pageTitle) + '</strong></div>' +
    '<div style="font-size:10px;margin-bottom:6px"><span style="color:var(--dim)">🔗 URL:</span> <span style="color:var(--accent)">' + _esc(currentUrl.slice(0, 100)) + '</span></div>' +
    '<div style="font-size:10px;color:var(--dim);margin-bottom:4px">Navigation history:</div>' +
    (urlHistory.length ? urlHistory.map((u, i) => '<div class="url-entry' + (i === 0 ? ' current' : '') + '">' + (i === 0 ? '● ' : '  ') + _esc(u.slice(0, 90)) + '</div>').join('') : '<p class="empty">No navigations yet</p>') +
    '</div>\n' +

    // Row 2: Agent thoughts + Playbook + Taxonomy
    '<div class="panel" id="thoughts-panel"><h2>Agent Thoughts</h2>' +
    (lastThoughts.length ? lastThoughts.map(t => '<div class="thought"><div class="label">#' + t.invocation + ' — ' + t.action + '</div><div class="text">' + _esc(t.thought) + '</div></div>').join('') : '<p class="empty">No thoughts yet</p>') +
    '</div>\n' +

    '<div class="panel" id="playbook-panel"><h2>Playbook (per-run)</h2>' +
    (playbook ? '<pre>' + _esc(playbook.slice(-3000)) + '</pre>' : '<p class="empty">Empty</p>') +
    '</div>\n' +

    '<div class="panel" id="taxonomy-panel"><h2>Global Taxonomy</h2>' +
    (taxonomy ? '<pre>' + _esc(taxonomy.slice(-4000)) + '</pre>' : '<p class="empty">Empty</p>') +
    '</div>\n' +

    // Row 3: Action log (full width)
    '<div class="panel wide" id="log-panel"><h2>Action Log</h2>' +
    steps.slice(-40).reverse().map(s => '<div class="step-row match-' + s.matched + '"><strong>[STEP ' + s.step + ']</strong> ' + _esc(s.action) + (s.expect ? ' — expect: "' + _esc(s.expect).slice(0, 60) + '"' : '') + ' ' + (s.matched ? '✅' : '❌') + (s.screenshot ? ' 📸' : '') + '</div>').join('') +
    '</div>\n' +

    '</div>\n' +
    '<script>\n' +
    'var tid=setInterval(function(){fetch(window.location.href,{cache:"no-cache"}).then(function(r){return r.text()}).then(function(html){var d=new DOMParser().parseFromString(html,"text/html");["#status-bar","#aria-panel","#screenshot-panel","#stream-panel","#thoughts-panel","#playbook-panel","#taxonomy-panel","#log-panel"].forEach(function(id){var el=document.querySelector(id);var n=d.querySelector(id);if(el&&n)el.innerHTML=n.innerHTML})}).catch(function(){})},5000);\n' +
    '</script>\n';

  const dashboardPath = path.join(runDir, 'dashboard.html');
  fs.writeFileSync(dashboardPath, html, 'utf-8');
  return dashboardPath;
}

function _esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function _readIfExists(p) { try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; } }
function _listScreenshots(dir) { try { return fs.readdirSync(path.join(dir, "media", "screenshots")).filter(f => f.endsWith('.png')).sort(); } catch { return []; } }
function _unique(arr) { return [...new Set(arr)]; }
function _extractTitle(aria) {
  if (!aria) return '(unknown)';
  const m = aria.match(/heading "([^"]+)"\s*\[level=1\]/);
  return m ? m[1] : aria.split('\n')[0]?.replace(/^-\s*/, '').slice(0, 80) || '(unknown)';
}

function _readThoughts(p) {
  try {
    return fs.readFileSync(p, 'utf-8').trim().split('\n').map(line => {
      try {
        const e = JSON.parse(line);
        const resp = e.response || '';
        const s = resp.split(/[.!?]\s/)[0] || '';
        return { invocation: e.invocation || '?', action: e.has_plan ? '📋 Plan' : (e.tool_rounds > 1 ? '🔧 Tools' : '💭 Think'), thought: s.slice(0, 150) + (s.length > 150 ? '…' : '') };
      } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}
