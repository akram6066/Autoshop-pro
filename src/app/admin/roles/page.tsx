import Link from "next/link";
import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  ADMIN_ROLES,
  ADMIN_ROLE_LABELS,
  PERMISSIONS,
  PERMISSION_LABELS,
  ROLE_PERMISSIONS,
  isAdminRole,
  type AdminRole,
} from "@/lib/admin/permissions";
import { AdminPageWrapper } from "@/app/admin/_components/AdminUI";
import { ChartCard } from "@/app/admin/_components/charts";

export const metadata = { title: "Roles & access — Admin" };

const muted = { color: "#64748b" } as const;
const cell = {
  padding: "8px 10px",
  borderBottom: "1px solid #f1f5f9",
  fontSize: "0.8125rem",
} as const;

export default async function RolesPage() {
  await requirePermissionPage("admins.manage");

  const db = adminDb();
  const { data: rows } = await db
    .from("platform_admins")
    .select("user_id, role, granted_at")
    .order("granted_at", { ascending: true });
  const admins = (rows ?? []) as Array<{
    user_id: string;
    role: string;
    granted_at: string;
  }>;
  const ids = admins.map((a) => a.user_id);
  const { data: profiles } = ids.length
    ? await db.from("profiles").select("id, full_name").in("id", ids)
    : { data: [] };
  const names = new Map(
    ((profiles ?? []) as Array<{ id: string; full_name: string | null }>).map(
      (p) => [p.id, p.full_name],
    ),
  );
  const emails = new Map<string, string | null>();
  await Promise.all(
    ids.map(async (uid) => {
      const { data } = await db.auth.admin.getUserById(uid);
      emails.set(uid, data?.user?.email ?? null);
    }),
  );

  return (
    <AdminPageWrapper maxWidth={1100}>
      <h1 style={{ fontSize: "1.5rem", fontWeight: 700, margin: "0 0 4px" }}>
        Roles & access
      </h1>
      <p style={{ ...muted, fontSize: "0.875rem", margin: "0 0 16px" }}>
        Each administrator holds exactly one role. What a role may do is fixed
        in the platform&apos;s code and enforced on the server and in the
        database, so it can only change through a reviewed release, not from
        this page. To give someone a role, open their profile under{" "}
        <Link href="/admin/users">Users</Link>.
      </p>

      <ChartCard
        title="Current administrators"
        subtitle={`${admins.length} total`}
      >
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              {["Administrator", "Email", "Role", "Since"].map((h) => (
                <th
                  key={h}
                  style={{
                    ...cell,
                    textAlign: "left",
                    color: "#64748b",
                    fontWeight: 600,
                  }}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {admins.map((a) => (
              <tr key={a.user_id}>
                <td style={cell}>
                  <Link href={`/admin/users/${a.user_id}`}>
                    {names.get(a.user_id) || "Unnamed"}
                  </Link>
                </td>
                <td style={cell}>{emails.get(a.user_id) ?? "—"}</td>
                <td style={cell}>
                  {isAdminRole(a.role) ? ADMIN_ROLE_LABELS[a.role] : a.role}
                </td>
                <td style={cell}>
                  {new Date(a.granted_at).toLocaleDateString("en-KE")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </ChartCard>

      <div style={{ height: 16 }} />
      <ChartCard title="What each role can do">
        <div style={{ overflowX: "auto" }}>
          <table
            style={{ width: "100%", borderCollapse: "collapse", minWidth: 640 }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    ...cell,
                    textAlign: "left",
                    color: "#64748b",
                    fontWeight: 600,
                  }}
                >
                  Permission
                </th>
                {ADMIN_ROLES.map((r) => (
                  <th
                    key={r}
                    style={{
                      ...cell,
                      textAlign: "center",
                      color: "#64748b",
                      fontWeight: 600,
                    }}
                  >
                    {ADMIN_ROLE_LABELS[r]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PERMISSIONS.map((p) => (
                <tr key={p}>
                  <td style={cell}>
                    {PERMISSION_LABELS[p]} <span style={muted}>({p})</span>
                  </td>
                  {ADMIN_ROLES.map((r: AdminRole) => {
                    const yes = ROLE_PERMISSIONS[r].has(p);
                    return (
                      <td
                        key={r}
                        style={{
                          ...cell,
                          textAlign: "center",
                          color: yes ? "#15803d" : "#cbd5e1",
                          fontWeight: 700,
                        }}
                      >
                        <span aria-label={yes ? "Allowed" : "Not allowed"}>
                          {yes ? "✓" : "—"}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ChartCard>
    </AdminPageWrapper>
  );
}
