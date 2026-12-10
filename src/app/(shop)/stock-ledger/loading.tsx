export default function StockLedgerLoading() {
  return (
    <div>
      <div className="mb-6">
        <div
          className="h-8 w-44 rounded animate-pulse-soft"
          style={{ background: "var(--color-skeleton)" }}
        />
      </div>
      <div className="space-y-3">
        {[1, 2, 3, 4, 5].map((i) => (
          <div
            key={i}
            className="h-16 rounded-xl animate-pulse-soft"
            style={{ background: "var(--color-skeleton-subtle)" }}
          />
        ))}
      </div>
    </div>
  );
}
