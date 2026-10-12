export default function Panel({ title, wide, children }) {
  return (
    <div className={'panel' + (wide ? ' wide' : '')}>
      <h2>{title}</h2>
      {children}
    </div>
  );
}
