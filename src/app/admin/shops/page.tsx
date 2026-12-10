import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import {
  AdminCard,
  AdminPageHeader,
  AdminPageWrapper,
  AdminPagination,
  AdminTable,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";
import { ShopTabs } from "./_components/ShopTabs";
import { ShopWarningBanner } from "./_components/ShopWarningBanner";
import { ActiveShopsTable, type ShopRow } from "./_components/ActiveShopsTable";
import {
  DeletedShopsTable,
  type DeletedShopRow,
} from "./_components/DeletedShopsTable";

interface PageProps {
  searchParams: Promise<{ tab?: string; page?: string }>;
}

interface ProfileRow {
  id: string;
  full_name: string | null;
}

const PAGE_SIZE = 20;

export default async function AdminShopsPage({ searchParams }: PageProps) {
  const admin = await requirePermissionPage("businesses.view");
  const { tab = "active", page } = await searchParams;
  const pageNum = parseAdminPage(page);
  const showDeleted = tab === "deleted";

  const db = adminDb();
  const { data: rpcData, error: rpcError } = await db.rpc("admin_list_shops", {
    p_admin_id: admin.adminId,
    p_deleted: showDeleted,
    p_page: pageNum,
    p_page_size: PAGE_SIZE,
  });

  let activeCount = 0;
  let deletedCount = 0;
  let activeShops: ShopRow[] = [];
  let deletedShops: DeletedShopRow[] = [];
  const ownerMap = new Map<string, string>();
  const deletedByMap = new Map<string, string>();

  if (!rpcError && rpcData) {
    const payload = rpcData as {
      activeCount?: number;
      deletedCount?: number;
      rows?: Array<Record<string, unknown>>;
    };
    activeCount = payload.activeCount ?? 0;
    deletedCount = payload.deletedCount ?? 0;
    const rows = payload.rows ?? [];

    if (showDeleted) {
      deletedShops = rows.map((r) => {
        const deletedBy = (r.deleted_by as string | null) ?? null;
        if (deletedBy && typeof r.deleted_by_name === "string") {
          deletedByMap.set(deletedBy, r.deleted_by_name);
        }
        return {
          id: String(r.id),
          name: String(r.name),
          address: (r.address as string | null) ?? null,
          deleted_at: String(r.deleted_at),
          deleted_by: deletedBy,
        };
      });
    } else {
      activeShops = rows.map((r) => {
        const id = String(r.id);
        if (typeof r.owner_name === "string") {
          ownerMap.set(id, r.owner_name);
        }
        return {
          id,
          name: String(r.name),
          address: (r.address as string | null) ?? null,
          created_at: String(r.created_at),
          shop_members: [{ count: Number(r.member_count ?? 0) }],
        };
      });
    }
  } else {
    // Paginated PostgREST fallback (limits .in() to <= 20 UUIDs)
    const from = (pageNum - 1) * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const [activeCountRes, deletedCountRes] = await Promise.all([
      db
        .from("shops")
        .select("id", { count: "exact", head: true })
        .is("deleted_at", null),
      db
        .from("shops")
        .select("id", { count: "exact", head: true })
        .not("deleted_at", "is", null),
    ]);
    activeCount = activeCountRes.count ?? 0;
    deletedCount = deletedCountRes.count ?? 0;

    if (!showDeleted) {
      const { data: shopsData } = await db
        .from("shops")
        .select("id, name, address, created_at, shop_members(count)")
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .range(from, to);

      activeShops = (shopsData ?? []) as ShopRow[];
      const pageShopIds = activeShops.map((s) => s.id);

      if (pageShopIds.length > 0) {
        const { data: ownerRows } = await db
          .from("shop_members")
          .select("shop_id, user_id")
          .eq("role", "owner")
          .in("shop_id", pageShopIds);

        const ownerIds = [
          ...new Set(
            (ownerRows ?? []).map((m) => m.user_id as string).filter(Boolean),
          ),
        ];
        if (ownerIds.length > 0) {
          const { data: profiles } = await db
            .from("profiles")
            .select("id, full_name")
            .in("id", ownerIds);
          const profileMap = new Map(
            (profiles ?? []).map((p: ProfileRow) => [
              p.id,
              p.full_name ?? "Unknown",
            ]),
          );
          (ownerRows ?? []).forEach((m) =>
            ownerMap.set(
              m.shop_id as string,
              profileMap.get(m.user_id as string) ?? "Unknown",
            ),
          );
        }
      }
    } else {
      const { data: deleted } = await db
        .from("shops")
        .select("id, name, address, deleted_at, deleted_by")
        .not("deleted_at", "is", null)
        .order("deleted_at", { ascending: false })
        .range(from, to);

      deletedShops = (deleted ?? []) as DeletedShopRow[];
      const deleterIds = [
        ...new Set(deletedShops.map((s) => s.deleted_by).filter(Boolean)),
      ] as string[];

      if (deleterIds.length > 0) {
        const { data: deleters } = await db
          .from("profiles")
          .select("id, full_name")
          .in("id", deleterIds);
        (deleters ?? []).forEach((p: ProfileRow) =>
          deletedByMap.set(p.id, p.full_name ?? "Admin"),
        );
      }
    }
  }

  const totalCount = showDeleted ? deletedCount : activeCount;
  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  const activeHeaders = [
    "Shop",
    "Address",
    "Owner",
    "Members",
    "Created",
    "Actions",
  ];
  const deletedHeaders = [
    "Shop",
    "Address",
    "Deleted by",
    "Deleted on",
    "Action",
  ];

  return (
    <AdminPageWrapper>
      <AdminPageHeader
        title="Shops"
        description="Manage all registered shops — edit details, delete, or restore from trash."
      />
      <ShopTabs
        showDeleted={showDeleted}
        activeCount={activeCount}
        deletedCount={deletedCount}
      />
      {showDeleted && <ShopWarningBanner deletedCount={deletedCount} />}

      <AdminCard>
        <AdminTable headers={showDeleted ? deletedHeaders : activeHeaders}>
          {showDeleted ? (
            <DeletedShopsTable
              shops={deletedShops}
              deletedByMap={deletedByMap}
            />
          ) : (
            <ActiveShopsTable shops={activeShops} ownerMap={ownerMap} />
          )}
        </AdminTable>
      </AdminCard>

      <AdminPagination
        current={pageNum}
        total={totalPages}
        hrefFn={(p) => `?tab=${showDeleted ? "deleted" : "active"}&page=${p}`}
      />
    </AdminPageWrapper>
  );
}
