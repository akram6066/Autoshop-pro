import {
  AdminBadge,
  AdminEmptyRow,
  AdminInitial,
  AdminTD,
} from "@/app/admin/_components/AdminUI";
import Link from "next/link";
import { DeleteUserButton } from "./DeleteUserButton";
import { AdminRoleButton } from "./AdminRoleButton";
import { SuspendUserButton } from "./SuspendUserButton";
import { ADMIN_ROLE_LABELS, type AdminRole } from "@/lib/admin/permissions";

export interface MergedUser {
  id: string;
  email: string | null;
  full_name: string | null;
  is_admin: boolean;
  admin_role?: AdminRole | null;
  suspended?: boolean;
  last_sign_in_at?: string | null;
  business_count?: number;
  created_at: string;
}

interface Props {
  users: MergedUser[];
  currentUserId: string;
  canManageAdmins: boolean;
  canDeleteUsers: boolean;
  canSuspendUsers: boolean;
}

export function UsersTable({
  users,
  currentUserId,
  canManageAdmins,
  canDeleteUsers,
  canSuspendUsers,
}: Props) {
  return (
    <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
      <table
        style={{ width: "100%", borderCollapse: "collapse", minWidth: 650 }}
      >
        <thead>
          <tr style={{ background: "#f8fafc" }}>
            {[
              "User",
              "Email",
              "Role",
              "Status",
              "Businesses",
              "Last sign-in",
              "Joined",
              "Admin",
              "Action",
            ].map((h) => (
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
                }}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {users.length === 0 ? (
            <AdminEmptyRow colSpan={9} message="No users found." />
          ) : (
            users.map((u) => (
              <tr key={u.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <AdminTD>
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 10 }}
                  >
                    <AdminInitial
                      name={u.full_name ?? u.email ?? "?"}
                      bg={u.admin_role ? "#fef9c3" : "#e0f2fe"}
                      color={u.admin_role ? "#a16207" : "#0369a1"}
                      round
                    />
                    <span
                      style={{
                        fontSize: "0.9375rem",
                        fontWeight: 500,
                        color: "#0f172a",
                      }}
                    >
                      <Link
                        href={`/admin/users/${u.id}`}
                        style={{
                          color: "inherit",
                          textDecoration: "underline",
                          textDecorationColor: "#cbd5e1",
                        }}
                      >
                        {u.full_name ?? u.email ?? "View profile"}
                      </Link>
                    </span>
                  </div>
                </AdminTD>
                <AdminTD style={{ fontSize: "0.875rem", color: "#475569" }}>
                  {u.email ?? "—"}
                </AdminTD>
                <AdminTD>
                  {u.admin_role ? (
                    <AdminBadge
                      label={ADMIN_ROLE_LABELS[u.admin_role]}
                      bg="#fef9c3"
                      color="#a16207"
                    />
                  ) : (
                    <AdminBadge label="User" bg="#f1f5f9" color="#475569" />
                  )}
                </AdminTD>
                <AdminTD>
                  {u.suspended ? (
                    <AdminBadge
                      label="Suspended"
                      bg="#fef3c7"
                      color="#92400e"
                    />
                  ) : (
                    <AdminBadge label="Active" bg="#dcfce7" color="#15803d" />
                  )}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem", color: "#475569" }}>
                  {u.business_count ?? 0}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem", color: "#94a3b8" }}>
                  {u.last_sign_in_at
                    ? new Date(u.last_sign_in_at).toLocaleDateString()
                    : "Never"}
                </AdminTD>
                <AdminTD style={{ fontSize: "0.8125rem", color: "#94a3b8" }}>
                  {new Date(u.created_at).toLocaleDateString()}
                </AdminTD>
                <AdminTD>
                  {canManageAdmins && (
                    <AdminRoleButton
                      userId={u.id}
                      userName={u.full_name ?? u.email ?? u.id}
                      currentRole={u.admin_role ?? null}
                      isSelf={u.id === currentUserId}
                    />
                  )}
                </AdminTD>
                <AdminTD>
                  {canSuspendUsers &&
                    u.id !== currentUserId &&
                    !u.admin_role && (
                      <SuspendUserButton
                        userId={u.id}
                        userName={u.full_name ?? u.email ?? u.id}
                        suspended={!!u.suspended}
                      />
                    )}
                  {canDeleteUsers && (
                    <DeleteUserButton
                      userId={u.id}
                      userName={u.full_name ?? u.email ?? u.id}
                      isSelf={u.id === currentUserId}
                    />
                  )}
                </AdminTD>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
