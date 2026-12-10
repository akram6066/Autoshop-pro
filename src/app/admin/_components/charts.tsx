/**
 * Small dependency-free SVG charts for the admin area (server-rendered, no client JS).
 * Colours: categorical slots from the validated palette, assigned in fixed order. Every chart
 * shows its values as text (labels / a table view), so no meaning rests on colour alone;
 * hovering a bar shows its value through the native tooltip.
 */

export const SERIES = {
  blue: "#257de0",
  orange: "#f47230",
  aqua: "#00b894",
  yellow: "#f2a600",
} as const;
export const SERIES_ORDER = [
  SERIES.blue,
  SERIES.orange,
  SERIES.aqua,
  SERIES.yellow,
];

const INK = "#0f172a";
const INK_MUTED = "#64748b";
const GRID = "#e2e8f0";
const SURFACE = "#ffffff";

export interface Point {
  label: string;
  value: number;
}

const nf = new Intl.NumberFormat("en-KE");

export function ChartCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      style={{
        background: SURFACE,
        border: `1px solid ${GRID}`,
        borderRadius: 12,
        padding: "18px 20px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        minWidth: 0,
      }}
    >
      <h2
        style={{
          fontSize: "0.9375rem",
          fontWeight: 700,
          color: INK,
          margin: 0,
        }}
      >
        {title}
      </h2>
      {subtitle && (
        <p
          style={{
            fontSize: "0.8125rem",
            color: INK_MUTED,
            margin: "2px 0 14px",
          }}
        >
          {subtitle}
        </p>
      )}
      {!subtitle && <div style={{ height: 14 }} />}
      {children}
    </section>
  );
}

function Empty({ text = "No data in this range yet." }: { text?: string }) {
  return (
    <p
      style={{
        fontSize: "0.875rem",
        color: INK_MUTED,
        padding: "28px 0",
        textAlign: "center",
        margin: 0,
      }}
    >
      {text}
    </p>
  );
}

/** Single-series column chart. A table view is always available underneath. */
export function BarChart({
  points,
  color = SERIES.blue,
  valueFormat = (v: number) => nf.format(v),
  unit = "",
}: {
  points: Point[];
  color?: string;
  valueFormat?: (v: number) => string;
  unit?: string;
}) {
  if (points.length === 0 || points.every((p) => p.value === 0))
    return <Empty />;

  const W = 560;
  const H = 150;
  const PAD_T = 14;
  const PAD_B = 4;
  const max = Math.max(...points.map((p) => p.value), 1);
  const slot = W / points.length;
  // Thin marks, with a 2px surface-coloured gap between neighbours.
  const barW = Math.max(2, Math.min(28, slot - 2));
  const plotH = H - PAD_T - PAD_B;
  const labelIdx = new Set([
    0,
    Math.floor((points.length - 1) / 2),
    points.length - 1,
  ]);

  return (
    <>
      <svg
        viewBox={`0 0 ${W} ${H + 18}`}
        role="img"
        aria-label={`Bar chart, ${points.length} periods, highest ${valueFormat(max)}${unit}`}
        style={{ width: "100%", height: "auto", display: "block" }}
      >
        <line x1="0" x2={W} y1={H - PAD_B} y2={H - PAD_B} stroke={GRID} />
        <line
          x1="0"
          x2={W}
          y1={PAD_T}
          y2={PAD_T}
          stroke={GRID}
          strokeDasharray="2 4"
        />
        <text x="0" y={PAD_T - 4} fontSize="10" fill={INK_MUTED}>
          {valueFormat(max)}
          {unit}
        </text>
        {points.map((p, i) => {
          const h = p.value === 0 ? 0 : Math.max(2, (p.value / max) * plotH);
          const x = i * slot + (slot - barW) / 2;
          const y = H - PAD_B - h;
          const r = Math.min(4, barW / 2, h);
          return (
            <g key={p.label + i}>
              <title>{`${p.label}: ${valueFormat(p.value)}${unit}`}</title>
              {h > 0 && (
                // Rounded data-end, square at the baseline.
                <path
                  d={`M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${y + h} Z`}
                  fill={color}
                />
              )}
              {/* Wider invisible target so thin bars are easy to hover. */}
              <rect
                x={i * slot}
                y={PAD_T}
                width={slot}
                height={plotH + PAD_B}
                fill="transparent"
              />
              {labelIdx.has(i) && (
                <text
                  x={x + barW / 2}
                  y={H + 12}
                  fontSize="10"
                  fill={INK_MUTED}
                  textAnchor={
                    i === 0
                      ? "start"
                      : i === points.length - 1
                        ? "end"
                        : "middle"
                  }
                >
                  {p.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <details style={{ marginTop: 6 }}>
        <summary
          style={{ fontSize: "0.75rem", color: INK_MUTED, cursor: "pointer" }}
        >
          View as table
        </summary>
        <table
          style={{
            width: "100%",
            fontSize: "0.8125rem",
            marginTop: 6,
            borderCollapse: "collapse",
          }}
        >
          <tbody>
            {points.map((p) => (
              <tr key={p.label} style={{ borderBottom: `1px solid ${GRID}` }}>
                <td style={{ padding: "3px 0", color: INK_MUTED }}>
                  {p.label}
                </td>
                <td
                  style={{ padding: "3px 0", textAlign: "right", color: INK }}
                >
                  {valueFormat(p.value)}
                  {unit}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </>
  );
}

/** Part-of-whole: one stacked bar (2px gaps) with a legend whose rows carry the numbers as text. */
export function DistributionBar({
  items,
}: {
  items: Array<{ label: string; value: number }>;
}) {
  const total = items.reduce((s, i) => s + i.value, 0);
  if (total === 0) return <Empty text="No subscriptions yet." />;
  const shown = items.filter((i) => i.value > 0);

  return (
    <>
      <div
        role="img"
        aria-label={shown.map((i) => `${i.label} ${i.value}`).join(", ")}
        style={{
          display: "flex",
          gap: 2,
          height: 14,
          borderRadius: 4,
          overflow: "hidden",
          marginBottom: 14,
        }}
      >
        {shown.map((i) => (
          <div
            key={i.label}
            title={`${i.label}: ${nf.format(i.value)}`}
            style={{
              flex: i.value,
              background: SERIES_ORDER[items.indexOf(i) % SERIES_ORDER.length],
              minWidth: 2,
            }}
          />
        ))}
      </div>
      <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
        {items.map((i, idx) => (
          <li
            key={i.label}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "4px 0",
              fontSize: "0.875rem",
            }}
          >
            <span
              aria-hidden
              style={{
                width: 10,
                height: 10,
                borderRadius: 2,
                background: SERIES_ORDER[idx % SERIES_ORDER.length],
              }}
            />
            <span style={{ flex: 1, color: INK }}>{i.label}</span>
            <span style={{ color: INK, fontWeight: 600 }}>
              {nf.format(i.value)}
            </span>
            <span style={{ color: INK_MUTED, width: 44, textAlign: "right" }}>
              {Math.round((i.value / total) * 100)}%
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

/** One headline number. `value === null` renders "n/a" so a missing metric is never shown as 0. */
export function StatTile({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: string | number | null;
  hint?: string;
  tone?: "default" | "warning" | "danger";
}) {
  const color =
    tone === "danger" ? "#b91c1c" : tone === "warning" ? "#a16207" : INK;
  return (
    <div
      style={{
        background: SURFACE,
        border: `1px solid ${GRID}`,
        borderRadius: 12,
        padding: "14px 16px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        minWidth: 0,
      }}
    >
      <div
        style={{
          fontSize: "0.75rem",
          fontWeight: 600,
          color: INK_MUTED,
          textTransform: "uppercase",
          letterSpacing: "0.04em",
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: "1.5rem",
          fontWeight: 700,
          color,
          margin: "4px 0 2px",
        }}
      >
        {value === null
          ? "n/a"
          : typeof value === "number"
            ? nf.format(value)
            : value}
      </div>
      {hint && (
        <div style={{ fontSize: "0.75rem", color: INK_MUTED }}>{hint}</div>
      )}
    </div>
  );
}
