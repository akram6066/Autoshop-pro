import Link from "next/link";
import {
  RANGE_LABELS,
  RANGE_PRESETS,
  type ResolvedRange,
} from "@/lib/admin/dateRange";

/** Presets are plain links (shareable URLs, no client JS); the custom range is a GET form. */
export function DateRangeFilter({
  active,
  fromInput,
  toInput,
}: {
  active: ResolvedRange;
  fromInput: string;
  toInput: string;
}) {
  const chip = (isActive: boolean): React.CSSProperties => ({
    padding: "6px 12px",
    borderRadius: 8,
    fontSize: "0.8125rem",
    fontWeight: 600,
    textDecoration: "none",
    border: "1px solid #e2e8f0",
    background: isActive ? "#0f172a" : "white",
    color: isActive ? "white" : "#475569",
  });
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        alignItems: "center",
        marginBottom: 20,
      }}
    >
      {RANGE_PRESETS.map((p) => (
        <Link
          key={p}
          href={`?range=${p}`}
          style={chip(active.key === p)}
          aria-current={active.key === p ? "true" : undefined}
        >
          {RANGE_LABELS[p]}
        </Link>
      ))}
      <form
        method="GET"
        style={{
          display: "flex",
          gap: 6,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <input type="hidden" name="range" value="custom" />
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          From{" "}
          <input
            className="input"
            type="date"
            name="from"
            defaultValue={fromInput}
            required
            style={{ width: 150 }}
          />
        </label>
        <label style={{ fontSize: "0.75rem", color: "#64748b" }}>
          To{" "}
          <input
            className="input"
            type="date"
            name="to"
            defaultValue={toInput}
            required
            style={{ width: 150 }}
          />
        </label>
        <button
          type="submit"
          className="btn btn-sm btn-secondary"
          style={
            active.key === "custom" ? { borderColor: "#0f172a" } : undefined
          }
        >
          Apply
        </button>
      </form>
    </div>
  );
}
