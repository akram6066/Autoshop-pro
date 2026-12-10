export default function TransfersLoading() {
  return (
    <div>
      <div className="mb-6">
        <div
          className="h-8 w-52 rounded animate-pulse-soft"
          style={{ background: "var(--color-skeleton)" }}
        />
      </div>
      <div className="space-y-3">
        {[1, 2, 3, 4].map((i) => (
          <div
            key={i}
            className="h-20 rounded-xl animate-pulse-soft"
            style={{ background: "var(--color-skeleton-subtle)" }}
          />
        ))}
      </div>
    </div>
  );
}
