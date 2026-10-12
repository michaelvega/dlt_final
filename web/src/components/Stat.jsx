export default function Stat({ label, children }) {
  return (
    <div className="stat">
      <span>{label}:</span> <strong>{children}</strong>
    </div>
  );
}
