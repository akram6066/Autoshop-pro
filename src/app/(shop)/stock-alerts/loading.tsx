export default function StockAlertsLoading() {
  const row = (
    <div
      className="h-14 mx-4 my-2 rounded-lg animate-pulse-soft"
      style={{ background: "var(--color-skeleton-subtle)" }}
    />
  );

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-6">
        <div>
          <div
            className="h-4 w-24 rounded mb-3 animate-pulse-soft"
            style={{ background: "var(--color-skeleton-subtle)" }}
          />
          <div
            className="h-8 w-40 rounded mb-2 animate-pulse-soft"
            style={{ background: "var(--color-skeleton)" }}
          />
          <div
            className="h-4 w-56 rounded animate-pulse-soft"
            style={{ background: "var(--color-skeleton)" }}
          />
        </div>
        <div
          className="h-9 w-28 rounded-lg animate-pulse-soft"
          style={{ background: "var(--color-skeleton)" }}
        />
      </div>

      {/* Status filter pills */}
      <div className="flex flex-wrap gap-2 mb-4">
        {[84, 128, 128].map((w, idx) => (
          <div
            key={idx}
            className="h-8 rounded-full animate-pulse-soft"
            style={{ width: w, background: "var(--color-skeleton-subtle)" }}
          />
        ))}
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap gap-3 mb-5">
        <div
          className="h-9 flex-1 min-w-48 rounded-lg animate-pulse-soft"
          style={{ background: "var(--color-skeleton-subtle)" }}
        />
        {[140, 140, 130].map((w, idx) => (
          <div
            key={idx}
            className="h-9 rounded-lg animate-pulse-soft"
            style={{ width: w, background: "var(--color-skeleton-subtle)" }}
          />
        ))}
      </div>

      {/* Table */}
      <div className="card">
        {Array.from({ length: 7 }).map((_, i) => (
          <div key={i}>{row}</div>
        ))}
      </div>
    </div>
  );
}
