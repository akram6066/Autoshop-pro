import Link from "next/link";

// ── AdminPageWrapper ─────────────────────────────────────────────────────────
// Responsive outer container for every admin page.
// px-4 py-5 on mobile → px-6 py-6 on sm → px-9 py-8 on lg
export function AdminPageWrapper({
  children,
  maxWidth = 1100,
}: {
  children: React.ReactNode;
  maxWidth?: number;
}) {
  return (
    <div
      className="px-4 py-5 sm:px-6 sm:py-6 lg:px-9 lg:py-8"
      style={{ maxWidth }}
    >
      {children}
    </div>
  );
}

// ── AdminCard ────────────────────────────────────────────────────────────────
export function AdminCard({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: React.CSSProperties;
}) {
  return (
    <div
      style={{
        background: "white",
        border: "1px solid #e2e8f0",
        borderRadius: 12,
        overflow: "hidden",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

// ── AdminPageHeader ──────────────────────────────────────────────────────────
export function AdminPageHeader({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  return (
    <>
      <h1
        style={{
          fontSize: "1.5rem",
          fontWeight: 700,
          color: "#0f172a",
          marginBottom: 6,
        }}
      >
        {title}
      </h1>
      <p style={{ fontSize: "0.9375rem", color: "#64748b", marginBottom: 28 }}>
        {description}
      </p>
    </>
  );
}

// ── AdminBadge ───────────────────────────────────────────────────────────────
export function AdminBadge({
  label,
  bg,
  color,
}: {
  label: string;
  bg: string;
  color: string;
}) {
  return (
    <span
      style={{
        fontSize: "0.75rem",
        fontWeight: 600,
        padding: "3px 10px",
        borderRadius: 999,
        background: bg,
        color,
      }}
    >
      {label}
    </span>
  );
}

// ── AdminTable ───────────────────────────────────────────────────────────────
// Horizontally scrollable on small screens so tables never break the layout.
export function AdminTable({
  headers,
  children,
}: {
  headers: string[];
  children: React.ReactNode;
}) {
  return (
    <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
      <table
        style={{ width: "100%", borderCollapse: "collapse", minWidth: 540 }}
      >
        <thead>
          <tr style={{ background: "#f8fafc" }}>
            {headers.map((h) => (
              <th
                key={h}
                style={{
                  padding: "11px 16px",
                  textAlign: "left",
                  fontSize: "0.75rem",
                  fontWeight: 600,
                  color: "#64748b",
                  letterSpacing: "0.05em",
                  textTransform: "uppercase",
                  borderBottom: "1px solid #e2e8f0",
                  whiteSpace: "nowrap",
                }}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

// ── AdminTD ──────────────────────────────────────────────────────────────────
export function AdminTD({
  children,
  style,
}: {
  children?: React.ReactNode;
  style?: React.CSSProperties;
}) {
  return <td style={{ padding: "13px 16px", ...style }}>{children}</td>;
}

// ── AdminEmptyRow ────────────────────────────────────────────────────────────
export function AdminEmptyRow({
  colSpan,
  message,
}: {
  colSpan: number;
  message: string;
}) {
  return (
    <tr>
      <td
        colSpan={colSpan}
        style={{
          padding: "48px 16px",
          textAlign: "center",
          fontSize: "0.875rem",
          color: "#94a3b8",
        }}
      >
        {message}
      </td>
    </tr>
  );
}

/** Parses a `?page=` query string parameter safely into a positive integer >= 1. */
export function parseAdminPage(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "1", 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

// ── AdminPagination ──────────────────────────────────────────────────────────
export function AdminPagination({
  current,
  total,
  hrefFn,
}: {
  current: number;
  total: number;
  hrefFn: (p: number) => string;
}) {
  if (total <= 1) return null;

  const clampedCurrent = Math.min(Math.max(1, current), total);
  const windowPages = new Set<number>([1, total]);
  for (let p = clampedCurrent - 2; p <= clampedCurrent + 2; p++) {
    if (p >= 1 && p <= total) windowPages.add(p);
  }
  const sorted = [...windowPages].sort((a, b) => a - b);

  const items: Array<number | "ellipsis-start" | "ellipsis-end"> = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    if (i > 0 && p - sorted[i - 1] > 1) {
      items.push(i === 1 ? "ellipsis-start" : "ellipsis-end");
    }
    items.push(p);
  }

  const btnStyle = (active: boolean): React.CSSProperties => ({
    padding: "6px 12px",
    borderRadius: 6,
    fontSize: "0.875rem",
    fontWeight: active ? 700 : 500,
    background: active ? "#0f172a" : "white",
    color: active ? "white" : "#475569",
    border: "1px solid #e2e8f0",
    textDecoration: "none",
  });

  return (
    <div
      style={{
        display: "flex",
        gap: 6,
        marginTop: 20,
        justifyContent: "flex-end",
        alignItems: "center",
        flexWrap: "wrap",
      }}
    >
      {clampedCurrent > 1 && (
        <Link href={hrefFn(clampedCurrent - 1)} style={btnStyle(false)}>
          Prev
        </Link>
      )}
      {items.map((item) =>
        typeof item === "string" ? (
          <span
            key={item}
            style={{
              padding: "6px 6px",
              fontSize: "0.875rem",
              color: "#94a3b8",
            }}
          >
            …
          </span>
        ) : (
          <Link
            key={item}
            href={hrefFn(item)}
            aria-current={item === clampedCurrent ? "page" : undefined}
            style={btnStyle(item === clampedCurrent)}
          >
            {item}
          </Link>
        ),
      )}
      {clampedCurrent < total && (
        <Link href={hrefFn(clampedCurrent + 1)} style={btnStyle(false)}>
          Next
        </Link>
      )}
    </div>
  );
}

// ── AdminInitial ─────────────────────────────────────────────────────────────
// Coloured avatar initial chip used in rows
export function AdminInitial({
  name,
  bg,
  color,
  round,
}: {
  name: string;
  bg: string;
  color: string;
  round?: boolean;
}) {
  const ch = (name?.trim()?.[0] ?? "?").toUpperCase();
  return (
    <div
      style={{
        width: 34,
        height: 34,
        borderRadius: round ? "50%" : 8,
        background: bg,
        color,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontSize: "0.8125rem",
        fontWeight: 700,
        flexShrink: 0,
      }}
    >
      {ch}
    </div>
  );
}
