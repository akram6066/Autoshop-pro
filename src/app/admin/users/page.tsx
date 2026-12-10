import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  AdminCard,
  AdminPageWrapper,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";
import { UserSearchForm } from "./_components/UserSearchForm";
import { UsersTable, type MergedUser } from "./_components/UsersTable";
import { CreateAdminUserButton } from "./_components/CreateAdminUserButton";
import { hasPermission, type AdminRole } from "@/lib/admin/permissions";

interface PageProps {
  searchParams: Promise<{
    q?: string;
    page?: string;
    role?: string;
    status?: string;
  }>;
}

const PAGE_SIZE = 20;

export default async function AdminUsersPage({ searchParams }: PageProps) {
  const admin = await requirePermissionPage("users.view");
  const {
    q: rawQ = "",
    page,
    role: rawRole,
    status: rawStatus,
  } = await searchParams;
  const q = rawQ.trim().slice(0, 80);
  const role = [
    "none",
    "super_admin",
    "support_admin",
    "billing_admin",
    "technical_admin",
  ].includes(rawRole ?? "")
    ? rawRole!
    : null;
  const status = ["active", "suspended"].includes(rawStatus ?? "")
    ? rawStatus!
    : null;
  const pageNum = parseAdminPage(page);

  const db = adminDb();
  const { data: rpcData, error: rpcError } = await db.rpc(
    "admin_search_users",
    {
      p_admin_id: admin.adminId,
      p_search: q,
      p_role: role,
      p_status: status,
      p_page: pageNum,
      p_page_size: PAGE_SIZE,
    },
  );

  let total = 0;
  let users: MergedUser[] = [];
  let loadError = false;

  if (!rpcError && rpcData) {
    const payload = rpcData as { total?: number; rows?: MergedUser[] };
    total = payload.total ?? 0;
    users = payload.rows ?? [];
  } else {
    // No fallback that loads every user: fail visibly instead of degrading performance.
    loadError = true;
  }

  // Roles for just the users on this page (platform_admins is tiny and keyed by user_id).
  if (users.length > 0) {
    const { data: roles } = await db
      .from("platform_admins")
      .select("user_id, role")
      .in(
        "user_id",
        users.map((u) => u.id),
      );
    const roleMap = new Map(
      (roles ?? []).map((r) => [r.user_id as string, r.role as AdminRole]),
    );
    users = users.map((u) => ({ ...u, admin_role: roleMap.get(u.id) ?? null }));
  }

  const totalPages = Math.ceil(total / PAGE_SIZE);

  return (
    <AdminPageWrapper>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          marginBottom: 28,
          gap: 16,
        }}
      >
        <div>
          <h1
            style={{
              fontSize: "1.5rem",
              fontWeight: 700,
              color: "#0f172a",
              marginBottom: 6,
            }}
          >
            Users
          </h1>
          <p style={{ fontSize: "0.9375rem", color: "#64748b" }}>
            {total} registered account{total !== 1 ? "s" : ""}
          </p>
        </div>
        {hasPermission(admin.role, "admins.manage") && (
          <CreateAdminUserButton />
        )}
      </div>
      <UserSearchForm q={q} role={role ?? ""} status={status ?? ""} />
      {loadError && (
        <p role="alert" style={{ color: "#dc2626", marginBottom: 16 }}>
          Could not load users. Check that the latest database migrations are
          applied, then reload.
        </p>
      )}
      <AdminCard>
        <UsersTable
          users={users}
          currentUserId={admin.adminId}
          canManageAdmins={hasPermission(admin.role, "admins.manage")}
          canDeleteUsers={hasPermission(admin.role, "users.delete")}
          canSuspendUsers={hasPermission(admin.role, "users.manage")}
        />
      </AdminCard>
      <AdminPagination
        current={pageNum}
        total={totalPages}
        hrefFn={(p) =>
          `?${new URLSearchParams({ ...(q ? { q } : {}), ...(role ? { role } : {}), ...(status ? { status } : {}), page: String(p) })}`
        }
      />
    </AdminPageWrapper>
  );
}
