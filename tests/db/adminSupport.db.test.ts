/** Full-chain checks for 20261209120000_support_centre.sql. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const SUPER = ID(9911);
const SUPPORT = ID(9912);
const BILLING = ID(9913);
const CUSTOMER = ID(9914);
let db: TestDb;
let ticketId: string;

async function svc<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
) {
  const r = await runAs<T>(db, "service_role", null, sql, params);
  if (r.error) throw new Error(r.error);
  return r.rows ?? [];
}

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [SUPER, "super-sup@test.local"],
    [SUPPORT, "support-sup@test.local"],
    [BILLING, "billing-sup@test.local"],
    [CUSTOMER, "customer-sup@test.local"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.platform_admins (user_id, role) VALUES ($1,'super_admin'),($2,'support_admin'),($3,'billing_admin')",
    [SUPER, SUPPORT, BILLING],
  );
  const t = await db.query<{ id: string }>(
    "INSERT INTO public.contact_inquiries (name, email, subject, message) VALUES ('Cust','customer-sup@test.local','Cannot sell','I cannot record a sale today') RETURNING id",
  );
  ticketId = t[0].id;
}, 300_000);
afterAll(async () => {
  await db?.close();
});

describe("tickets", () => {
  it("new contact-form rows start open, normal priority, unassigned", async () => {
    const [t] = await svc<{
      ticket_status: string;
      priority: string;
      assigned_to: string | null;
    }>(
      "SELECT ticket_status, priority, assigned_to FROM public.contact_inquiries WHERE id = $1",
      [ticketId],
    );
    expect(t).toMatchObject({
      ticket_status: "open",
      priority: "normal",
      assigned_to: null,
    });
  });

  it("resolution time is stamped on resolve and cleared on reopen", async () => {
    await svc(
      "UPDATE public.contact_inquiries SET ticket_status = 'resolved' WHERE id = $1",
      [ticketId],
    );
    let [t] = await svc<{ resolved_at: string | null }>(
      "SELECT resolved_at FROM public.contact_inquiries WHERE id = $1",
      [ticketId],
    );
    expect(t.resolved_at).not.toBeNull();
    const stamp = t.resolved_at;
    await svc(
      "UPDATE public.contact_inquiries SET ticket_status = 'closed' WHERE id = $1",
      [ticketId],
    );
    [t] = await svc(
      "SELECT resolved_at FROM public.contact_inquiries WHERE id = $1",
      [ticketId],
    );
    expect(t.resolved_at).toEqual(stamp); // closing a resolved ticket keeps the original time
    await svc(
      "UPDATE public.contact_inquiries SET ticket_status = 'open' WHERE id = $1",
      [ticketId],
    );
    [t] = await svc(
      "SELECT resolved_at FROM public.contact_inquiries WHERE id = $1",
      [ticketId],
    );
    expect(t.resolved_at).toBeNull();
  });

  it("rejects unknown statuses and priorities", async () => {
    await expect(
      svc(
        "UPDATE public.contact_inquiries SET ticket_status = 'bogus' WHERE id = $1",
        [ticketId],
      ),
    ).rejects.toThrow();
    await expect(
      svc(
        "UPDATE public.contact_inquiries SET priority = 'bogus' WHERE id = $1",
        [ticketId],
      ),
    ).rejects.toThrow();
  });

  it("legacy inbox status is untouched by the workflow", async () => {
    const [t] = await svc<{ status: string }>(
      "SELECT status FROM public.contact_inquiries WHERE id = $1",
      [ticketId],
    );
    expect(t.status).toBe("new");
  });
});

describe("notes and access", () => {
  it("stores internal notes and communication entries, rejects other kinds and empty bodies", async () => {
    await svc(
      "INSERT INTO public.ticket_notes (ticket_id, author_id, kind, body) VALUES ($1,$2,'internal','checked logs')",
      [ticketId, SUPPORT],
    );
    await svc(
      "INSERT INTO public.ticket_notes (ticket_id, author_id, kind, body) VALUES ($1,$2,'communication','emailed customer')",
      [ticketId, SUPPORT],
    );
    await expect(
      svc(
        "INSERT INTO public.ticket_notes (ticket_id, kind, body) VALUES ($1,'public','x')",
        [ticketId],
      ),
    ).rejects.toThrow();
    await expect(
      svc(
        "INSERT INTO public.ticket_notes (ticket_id, kind, body) VALUES ($1,'internal','')",
        [ticketId],
      ),
    ).rejects.toThrow();
  });

  it("signed-in users cannot read or write notes or call the admin functions", async () => {
    const read = await runAs(
      db,
      "authenticated",
      CUSTOMER,
      "SELECT * FROM public.ticket_notes",
    );
    expect(read.error).toBeTruthy();
    const call = await runAs(
      db,
      "authenticated",
      CUSTOMER,
      "SELECT public.admin_ticket_detail($1,$2)",
      [SUPER, ticketId],
    );
    expect(call.error).toMatch(/permission denied/i);
  });

  it("detail shows notes, matches the customer's account, and lists only support-capable assignees", async () => {
    const [r] = await svc<{
      d: {
        notes: unknown[];
        account: { userId: string } | null;
        assignable: Array<{ id: string }>;
      };
    }>("SELECT public.admin_ticket_detail($1,$2) AS d", [SUPPORT, ticketId]);
    expect(r.d.notes).toHaveLength(2);
    expect(r.d.account?.userId).toBe(CUSTOMER);
    const ids = r.d.assignable.map((a) => a.id);
    expect(ids).toContain(SUPPORT);
    expect(ids).toContain(SUPER);
    expect(ids).not.toContain(BILLING);
  });

  it("list filters, counts and pagination work; non-admins are refused", async () => {
    const [r] = await svc<{
      l: { total: number; rows: unknown[]; counts: Record<string, number> };
    }>(
      "SELECT public.admin_list_tickets($1,'open',NULL,NULL,false,'cannot',1,5) AS l",
      [SUPPORT],
    );
    expect(r.l.total).toBe(1);
    expect(r.l.counts.open).toBeGreaterThanOrEqual(1);
    await expect(
      svc("SELECT public.admin_list_tickets($1)", [CUSTOMER]),
    ).rejects.toThrow(/platform admin/i);
    await expect(
      svc("SELECT public.admin_list_tickets($1,'bogus')", [SUPPORT]),
    ).rejects.toThrow(/Invalid status/);
  });

  it("deleting the business a ticket is linked to keeps the ticket and clears the link", async () => {
    const shop = await db.query<{ id: string }>(
      "INSERT INTO public.shops (name) VALUES ('Gone Shop') RETURNING id",
    );
    const t = await db.query<{ id: string }>(
      "INSERT INTO public.contact_inquiries (name,email,subject,message,shop_id) VALUES ('A','a2@x.test','linked','long enough message',$1) RETURNING id",
      [shop[0].id],
    );
    await svc("DELETE FROM public.shops WHERE id = $1", [shop[0].id]);
    const [row] = await svc<{ shop_id: string | null }>(
      "SELECT shop_id FROM public.contact_inquiries WHERE id = $1",
      [t[0].id],
    );
    expect(row).toBeDefined();
    expect(row.shop_id).toBeNull();
  });

  it("deleting a ticket removes its notes", async () => {
    const t = await db.query<{ id: string }>(
      "INSERT INTO public.contact_inquiries (name,email,subject,message) VALUES ('A','a@x.test','s','long enough message') RETURNING id",
    );
    await svc(
      "INSERT INTO public.ticket_notes (ticket_id, kind, body) VALUES ($1,'internal','n')",
      [t[0].id],
    );
    await svc("DELETE FROM public.contact_inquiries WHERE id = $1", [t[0].id]);
    const left = await svc(
      "SELECT 1 FROM public.ticket_notes WHERE ticket_id = $1",
      [t[0].id],
    );
    expect(left).toHaveLength(0);
  });
});
