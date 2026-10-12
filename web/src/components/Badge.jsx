export default function Badge({ kind = 'ok', children }) {
  return <span className={'badge badge-' + kind}>{children}</span>;
}

/** Escalation tier badge: 0 → ok, 1 → tier1, else tier2 (port of dashboard.js). */
export function EscalationBadge({ tier = 0 }) {
  const kind = tier === 0 ? 'ok' : tier === 1 ? 'tier1' : 'tier2';
  return <Badge kind={kind}>Tier {tier}</Badge>;
}
