import { adminDb } from "@/lib/admin/db";
import { requirePermissionPage } from "@/lib/admin/require-admin";
import { LogsFilters } from "./_components/LogsFilters";
import { LogsTable } from "./_components/LogsTable";
import { ClearLogsButton, PruneLogsButton } from "./_components/LogActions";
import {
  AdminPageWrapper,
  AdminPagination,
  parseAdminPage,
} from "@/app/admin/_components/AdminUI";

interface PageProps {
  searchParams: Promise<{ category?: string; level?: string; page?: string }>;
}

const PAGE_SIZE = 30;
const EXCLUDE_SHOP_TOMBSTONES =
  "details.is.null,details->>action.is.null,details->>action.neq.PERMANENT_DELETE_SHOP";

async function loadLogsPage(category: string, level: string, pageNum: number) {
  const from = (pageNum - 1) * PAGE_SIZE;
  const db = adminDb();
  const cutoff90d = new Date(
    Date.now() - 90 * 24 * 60 * 60 * 1000,
  ).toISOString();

  let query = db
    .from("admin_logs")
    .select(
      "id, category, level, message, details, path, user_id, shop_id, created_at",
      { count: "exact" },
    )
    .order("created_at", { ascending: false })
    .range(from, from + PAGE_SIZE - 1);

  if (category) query = query.eq("category", category);
  if (level) query = query.eq("level", level);

  // Run paged logs fetch and 90d+ prunable count concurrently (saves 3 round-trips)
  const [logsRes, oldCountRes] = await Promise.all([
    query,
    db
      .from("admin_logs")
      .select("id", { count: "exact", head: true })
      .lt("created_at", cutoff90d)
      .or(EXCLUDE_SHOP_TOMBSTONES),
  ]);

  const logs = logsRes.data ?? [];
  const total = logsRes.count ?? 0;
  const oldCount = oldCountRes.count ?? 0;

  const userIds = [
    ...new Set(logs.map((l) => l.user_id).filter(Boolean)),
  ] as string[];
  const shopIds = [
    ...new Set(logs.map((l) => l.shop_id).filter(Boolean)),
  ] as string[];

  const [profilesRes, shopsRes] = await Promise.all([
    userIds.length > 0
      ? db.from("profiles").select("id, full_name").in("id", userIds)
      : { data: [] },
    shopIds.length > 0
      ? db.from("shops").select("id, name").in("id", shopIds)
      : { data: [] },
  ]);

  return {
    logs,
    total,
    oldCount,
    userNames: new Map(
      (profilesRes.data ?? []).map((p) => [
        p.id as string,
        (p.full_name ?? "Unknown") as string,
      ]),
    ),
    shopNames: new Map(
      (shopsRes.data ?? []).map((s) => [
        s.id as string,
        (s.name ?? "Unknown") as string,
      ]),
    ),
  };
}

export default async function AdminLogsPage({ searchParams }: PageProps) {
  await requirePermissionPage("system.view");
  const { category = "", level = "", page } = await searchParams;
  const pageNum = parseAdminPage(page);
  const { logs, total, oldCount, userNames, shopNames } = await loadLogsPage(
    category,
    level,
    pageNum,
  );
  const totalPages = Math.ceil(total / PAGE_SIZE);

  function filterHref(overrides: Record<string, string>) {
    const p = new URLSearchParams({ category, level, page: "1", ...overrides });
    if (!overrides.category && !category) p.delete("category");
    if (!overrides.level && !level) p.delete("level");
    return `?${p.toString()}`;
  }

  return (
    <AdminPageWrapper maxWidth={1200}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 6,
        }}
      >
        <h1 style={{ fontSize: "1.5rem", fontWeight: 700, color: "#0f172a" }}>
          Logs
        </h1>
        <div style={{ display: "flex", gap: 8 }}>
          <PruneLogsButton oldCount={oldCount} />
          <ClearLogsButton total={total} category={category} level={level} />
        </div>
      </div>
      <p style={{ fontSize: "0.9375rem", color: "#64748b", marginBottom: 24 }}>
        {total} log entr{total !== 1 ? "ies" : "y"}
        {(category || level) && " matching current filters"}
      </p>

      <LogsFilters category={category} level={level} filterHref={filterHref} />
      <LogsTable logs={logs} userNames={userNames} shopNames={shopNames} />
      <AdminPagination
        current={pageNum}
        total={totalPages}
        hrefFn={(p) => filterHref({ page: String(p) })}
      />
    </AdminPageWrapper>
  );
}
