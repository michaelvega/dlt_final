import { useEffect, useRef, useState } from 'react';
import { subscribeAgentStream, fetchQuestion, submitAnswer } from '../api.js';

const MAX_CHARS = 100 * 1024;
const STATUS_LABEL = { idle: 'idle', running: 'running', success: 'success', exited: 'exited' };

/**
 * The "side chat" of the Live view — mirrors monitor.js stdout (SSE) plus the
 * agent's ask_user questions, with an input box that answers them via
 * POST /api/answer. The box is greyed out until a question is pending.
 */
export default function ChatSidebar({ dir }) {
  const [terminal, setTerminal] = useState('');
  const [status, setStatus] = useState('idle');
  const [pending, setPending] = useState('');      // current unanswered question
  const [history, setHistory] = useState([]);      // [{ q, a }] answered pairs
  const [answer, setAnswer] = useState('');
  const termRef = useRef(null);
  const lastQRef = useRef('');

  // Live monitor.js output.
  useEffect(() => {
    let buf = '';
    const flush = (chunk) => { buf = (buf + chunk).slice(-MAX_CHARS); setTerminal(buf); };
    const unsub = subscribeAgentStream({
      hello: (d) => { if (d.status) setStatus(d.status); },
      out: (d) => { if (d.text) flush(d.text); },
      status: (d) => { if (d.status) setStatus(d.status); },
    });
    return unsub;
  }, []);

  // Poll for the agent's pending question (question.txt).
  useEffect(() => {
    if (!dir) return;
    let cancelled = false;
    const poll = async () => {
      const q = await fetchQuestion(dir);
      if (cancelled) return;
      if (q && q !== lastQRef.current) {
        lastQRef.current = q;
        setPending(q);
      } else if (!q && lastQRef.current) {
        lastQRef.current = '';
        setPending('');
      }
    };
    poll();
    const id = setInterval(poll, 1500);
    return () => { cancelled = true; clearInterval(id); };
  }, [dir]);

  // Auto-scroll the terminal to the newest line.
  useEffect(() => {
    const el = termRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [terminal]);

  const send = async () => {
    const a = answer.trim();
    if (!a || !pending) return;
    const q = pending;
    const res = await submitAnswer(dir, a);
    if (res.ok) {
      setHistory((prev) => [...prev, { q, a }]);
      setAnswer('');
      setPending('');
      lastQRef.current = '';
    }
  };

  const badgeKind =
    status === 'success' ? 'ok'
      : status === 'exited' ? 'fail'
        : status === 'running' ? 'tier1'
          : 'ok';

  return (
    <div className="side-chat">
      <div className="side-chat-head">
        <span className="terminal-dot" />
        <span className="terminal-title">Live</span>
        <span className={`terminal-meta badge badge-${badgeKind}`}>{STATUS_LABEL[status] || status}</span>
      </div>

      <div className="side-chat-term" ref={termRef}>
        {terminal ? <pre>{terminal}</pre> : <p className="empty">Waiting for output…</p>}
      </div>

      <div className="side-chat-qa">
        {history.map((item, i) => (
          <div key={i} className="qa-pair">
            <div className="chat-q">{item.q}</div>
            <div className="chat-a">{item.a}</div>
          </div>
        ))}
        {pending && <div className="chat-q pending">{pending}</div>}
      </div>

      <div className="side-chat-input-row">
        <input
          className="chat-input"
          placeholder={pending ? 'Type your answer…' : 'no questions from AI yet'}
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') send(); }}
          disabled={!pending}
        />
        <button className="chat-send" onClick={send} disabled={!pending || !answer.trim()}>Send</button>
      </div>
    </div>
  );
}
