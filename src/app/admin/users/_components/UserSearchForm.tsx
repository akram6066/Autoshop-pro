import Link from "next/link";

const ROLE_OPTIONS = [
  ["", "Any role"],
  ["none", "Customers (no admin role)"],
  ["super_admin", "Super Admin"],
  ["support_admin", "Support Admin"],
  ["billing_admin", "Billing Admin"],
  ["technical_admin", "Technical Admin"],
] as const;

export function UserSearchForm({
  q,
  role,
  status,
}: {
  q: string;
  role: string;
  status: string;
}) {
  return (
    <form
      method="GET"
      style={{ marginBottom: 24, display: "flex", flexWrap: "wrap", gap: 10 }}
    >
      <input
        className="input"
        name="q"
        defaultValue={q}
        maxLength={80}
        placeholder="Search by name, email or business…"
        style={{ flex: "1 1 260px", maxWidth: 400 }}
      />
      <select
        className="input"
        name="role"
        defaultValue={role}
        aria-label="Filter by role"
        style={{ width: 210 }}
      >
        {ROLE_OPTIONS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <select
        className="input"
        name="status"
        defaultValue={status}
        aria-label="Filter by account status"
        style={{ width: 150 }}
      >
        <option value="">Any status</option>
        <option value="active">Active</option>
        <option value="suspended">Suspended</option>
      </select>
      <button type="submit" className="btn btn-primary btn-sm">
        Search
      </button>
      {(q || role || status) && (
        <Link href="/admin/users" className="btn btn-secondary btn-sm">
          Clear
        </Link>
      )}
    </form>
  );
}
