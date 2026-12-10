// @vitest-environment node
/**
 * POST /api/sync, commands that carry a `recovery` block (owner-reviewed
 * recovery of a quarantined offline operation). The client is not trusted:
 *
 *   * only the command's explicit owner, and only a server-verified OWNER of
 *     the request shop (role from the verified membership row);
 *   * only the four creator-scoped commands, for THIS shop, well formed;
 *   * an audit row is written BEFORE the command runs; if it cannot be
 *     written the command is NOT run;
 *   * the legacy "ownerless" window never applies to a recovery;
 *   * ordinary commands are untouched.
 *
 * The creator-scoped duplicate protection itself (a second creator / device
 * gets "Sync conflict") is the database's: tests/db/recoveryIdempotency.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const USER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";
const STAFF = "00000000-0000-4000-8000-0000000000c3";
const SHOP = "11111111-1111-4111-8111-111111111111";
const OTHER_SHOP = "11111111-1111-4111-8111-222222222222";
const OP = "22222222-2222-4222-8222-222222222221";
const OP2 = "22222222-2222-4222-8222-222222222222";
const OP3 = "22222222-2222-4222-8222-222222222223";
const SECRET = "Confidential customer note";

const state = vi.hoisted(() => ({
  role: "owner" as string,
  audit: { error: null as null | { message: string }, throws: false },
  rpcResult: { data: null as unknown, error: null as unknown },
}));
const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));

const supabase = {
  rpc,
  from: () => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          single: async () => ({ data: { role: state.role }, error: null }),
        }),
      }),
    }),
  }),
};

vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    (req: unknown) =>
      handler(req, { user: { id: USER }, supabase }),
}));
vi.mock("@/lib/api/rate-limit", () => ({
  enforceRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/api/logger", () => ({
  logRequest: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

beforeEach(() => {
  state.role = "owner";
  state.audit = { error: null, throws: false };
  state.rpcResult = { data: null, error: null };
  rpc.mockReset();
  rpc.mockImplementation(async (name: string) => {
    if (name === "log_audit_event") {
      if (state.audit.throws) throw new Error("network down");
      return { data: null, error: state.audit.error };
    }
    return state.rpcResult;
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const salePayload = (shop = SHOP) => ({
  sale: {
    id: "33333333-3333-4333-8333-333333333331",
    shop_id: shop,
    user_id: STAFF,
    note: SECRET,
  },
  items: [
    {
      id: "33333333-3333-4333-8333-333333333332",
      product_id: "33333333-3333-4333-8333-333333333333",
      quantity: 1,
    },
  ],
});

/** A recovery command as the client sends it (operation id = the original id). */
const recovery = (over: Record<string, unknown> = {}) => ({
  id: OP,
  owner_user_id: USER,
  command: "RECORD_SALE",
  payload: salePayload(),
  created_at: "2026-11-12T08:00:00.000Z",
  recovery: { legacy_actor_id: STAFF },
  ...over,
});

type Result = {
  id: string;
  success: boolean;
  error?: string;
  code?: string;
  transient?: boolean;
};

async function post(commands: Array<Record<string, unknown>>) {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shop_id: SHOP, commands }),
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as { results?: Result[] },
  };
}
const results = async (commands: Array<Record<string, unknown>>) =>
  (await post(commands)).body.results!;

const calls = (name: string) => rpc.mock.calls.filter(([n]) => n === name);
const order = () => rpc.mock.calls.map(([n]) => n as string);
const auditEvents = () =>
  calls("log_audit_event").map(
    ([, a]) => (a as { p_event_type: string }).p_event_type,
  );

// ─── a valid recovery ─────────────────────────────────────────────────────────

describe("a valid recovery by a verified owner", () => {
  it("writes the audit row BEFORE the command, runs it as the owner, and records the outcome", async () => {
    const [r] = await results([recovery()]);
    expect(r).toEqual({ id: OP, success: true });

    expect(order().filter((n) => n !== "refresh_sales_summary")).toEqual([
      "log_audit_event",
      "record_sale",
      "log_audit_event",
    ]);
    expect(auditEvents()).toEqual([
      "LEGACY_QUEUE_RECOVERY_ATTEMPTED",
      "LEGACY_QUEUE_RECOVERY_COMPLETED",
    ]);
    expect(calls("record_sale")).toHaveLength(1);
  });

  it("the audit row names the operation, the approving owner and the (unverified) hint, never the operation's content", async () => {
    await results([recovery()]);
    const [, args] = calls("log_audit_event")[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(args).toMatchObject({
      p_shop_id: SHOP,
      p_entity_type: "sync_command",
      p_entity_id: OP,
      p_severity: "warning",
      p_payload: {
        command: "RECORD_SALE",
        operation_id: OP,
        approved_by: USER,
        legacy_actor_id: STAFF,
      },
    });
    for (const [, a] of calls("log_audit_event")) {
      expect(JSON.stringify(a)).not.toContain(SECRET);
    }
  });

  it.each([
    [
      "RECORD_CUSTOMER_PAYMENT",
      {
        payment: {
          id: "33333333-3333-4333-8333-333333333341",
          shop_id: SHOP,
          customer_id: "33333333-3333-4333-8333-333333333342",
          amount: 10,
        },
      },
      "record_customer_payment",
    ],
    [
      "RECORD_INVENTORY_MOVEMENT",
      {
        movement: {
          id: "33333333-3333-4333-8333-333333333351",
          shop_id: SHOP,
          product_id: "33333333-3333-4333-8333-333333333333",
          quantity: 2,
        },
      },
      "record_inventory_movement",
    ],
    [
      "PROCESS_CUSTOMER_RETURN",
      {
        return: {
          id: "33333333-3333-4333-8333-333333333361",
          shop_id: SHOP,
          sale_id: "33333333-3333-4333-8333-333333333362",
          sale_item_id: "33333333-3333-4333-8333-333333333363",
          product_id: "33333333-3333-4333-8333-333333333333",
          quantity: 1,
        },
      },
      "process_customer_return",
    ],
  ])("%s is recoverable and reaches %s", async (command, payload, fn) => {
    const [r] = await results([recovery({ command, payload })]);
    expect(r.success).toBe(true);
    expect(calls(fn)).toHaveLength(1);
    expect(auditEvents()[0]).toBe("LEGACY_QUEUE_RECOVERY_ATTEMPTED");
  });
});

// ─── authorization ────────────────────────────────────────────────────────────

describe("authorization is enforced by the server", () => {
  it.each(["staff", "manager", ""])(
    "role '%s' is refused: recovery_not_authorized, nothing runs, no audit",
    async (role) => {
      state.role = role;
      const [r] = await results([recovery()]);
      expect(r).toMatchObject({
        id: OP,
        success: false,
        code: "recovery_not_authorized",
      });
      expect(r.transient).toBeUndefined();
      expect(calls("record_sale")).toHaveLength(0);
      expect(calls("log_audit_event")).toHaveLength(0);
    },
  );

  it.each([
    ["no owner at all", { owner_user_id: null }],
    ["a missing owner", { owner_user_id: undefined }],
    ["another user's entry", { owner_user_id: OTHER }],
  ])(
    "%s: owner_mismatch, even while the legacy window is open",
    async (_l, over) => {
      vi.stubEnv(
        "SYNC_LEGACY_OWNER_UNTIL",
        new Date(Date.now() + 5 * 86_400_000).toISOString(),
      );
      const [r] = await results([recovery(over)]);
      expect(r).toMatchObject({ success: false, code: "owner_mismatch" });
      expect(calls("record_sale")).toHaveLength(0);
      expect(calls("log_audit_event")).toHaveLength(0);
    },
  );

  it.each([
    "RECORD_STOCK_MOVEMENT",
    "TRANSFER_STOCK",
    "MANAGE_PRODUCT",
    "MANAGE_CUSTOMER",
    "CREATE_VARIANTS",
    "NOT_A_COMMAND",
  ])(
    "%s is not recoverable: recovery_not_supported, nothing runs, no audit",
    async (command) => {
      const [r] = await results([recovery({ command })]);
      expect(r).toMatchObject({
        success: false,
        code: "recovery_not_supported",
      });
      expect(
        rpc.mock.calls.filter(([n]) => n !== "refresh_sales_summary"),
      ).toHaveLength(0);
    },
  );

  it.each([
    ["an operation naming another shop", { payload: salePayload(OTHER_SHOP) }],
    ["a sale without items", { payload: { ...salePayload(), items: [] } }],
    [
      "a sale without an id",
      { payload: { sale: { shop_id: SHOP }, items: salePayload().items } },
    ],
    [
      "an invalid sale item",
      { payload: { ...salePayload(), items: [{ quantity: 1 }] } },
    ],
  ])("%s: recovery_invalid, nothing runs, no audit", async (_l, over) => {
    const [r] = await results([recovery(over)]);
    expect(r).toMatchObject({ success: false, code: "recovery_invalid" });
    expect(calls("record_sale")).toHaveLength(0);
    expect(calls("log_audit_event")).toHaveLength(0);
  });

  it("a malformed recovery block is rejected by the schema (HTTP 400)", async () => {
    const { status } = await post([
      recovery({ recovery: { legacy_actor_id: "nope" } }),
    ]);
    expect(status).toBe(400);
    expect(rpc).not.toHaveBeenCalled();
  });
});

// ─── audit failure prevents execution ─────────────────────────────────────────

describe("an audit-attempt failure prevents the command from running", () => {
  it("the audit RPC returns an error: NOT run, transient, retryable", async () => {
    state.audit.error = { message: "permission denied" };
    const [r] = await results([recovery()]);
    expect(r).toMatchObject({
      id: OP,
      success: false,
      transient: true,
      code: "recovery_audit_failed",
    });
    expect(calls("record_sale")).toHaveLength(0);
    expect(auditEvents()).toEqual(["LEGACY_QUEUE_RECOVERY_ATTEMPTED"]); // no outcome row either
  });

  it("the audit RPC throws or times out: NOT run, transient", async () => {
    state.audit.throws = true;
    const [r] = await results([recovery()]);
    expect(r).toMatchObject({
      success: false,
      transient: true,
      code: "recovery_audit_failed",
    });
    expect(calls("record_sale")).toHaveLength(0);
  });

  it("an audit failure for one recovery does not stop the others in the batch", async () => {
    let n = 0;
    rpc.mockImplementation(async (name: string) => {
      if (name !== "log_audit_event") return state.rpcResult;
      return n++ === 0
        ? { data: null, error: { message: "down" } }
        : { data: null, error: null };
    });
    const rs = await results([recovery({ id: OP }), recovery({ id: OP2 })]);
    expect(rs[0]).toMatchObject({
      code: "recovery_audit_failed",
      success: false,
    });
    expect(rs[1]).toEqual({ id: OP2, success: true });
    expect(calls("record_sale")).toHaveLength(1);
  });

  it("the OUTCOME row is best-effort: its failure never changes the command's result", async () => {
    let n = 0;
    rpc.mockImplementation(async (name: string) => {
      if (name !== "log_audit_event") return state.rpcResult;
      return n++ === 0
        ? { data: null, error: null }
        : { data: null, error: { message: "down" } };
    });
    const [r] = await results([recovery()]);
    expect(r).toEqual({ id: OP, success: true });
    expect(calls("record_sale")).toHaveLength(1);
  });
});

// ─── outcomes ─────────────────────────────────────────────────────────────────

describe("outcomes", () => {
  it("a creator-scoped conflict from the database reaches the client unchanged and is audited as a conflict", async () => {
    const message =
      "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.";
    state.rpcResult = { data: null, error: { code: "23505", message } };
    const [r] = await results([recovery()]);
    expect(r).toMatchObject({ id: OP, success: false, error: message });
    expect(r.transient).toBeUndefined();

    const failed = calls("log_audit_event")[1][1] as {
      p_event_type: string;
      p_payload: Record<string, unknown>;
    };
    expect(failed.p_event_type).toBe("LEGACY_QUEUE_RECOVERY_FAILED");
    expect(failed.p_payload).toMatchObject({
      conflict: true,
      transient: false,
    });
  });
});

// ─── ordinary commands are untouched ──────────────────────────────────────────

describe("ordinary commands", () => {
  const normal = (id: string) => ({
    id,
    owner_user_id: USER,
    command: "RECORD_SALE",
    payload: salePayload(),
    created_at: "2026-11-12T08:00:00.000Z",
  });

  it("run exactly as before: no recovery checks, no audit rows, any member role", async () => {
    state.role = "staff";
    const [r] = await results([normal(OP)]);
    expect(r).toEqual({ id: OP, success: true });
    expect(calls("log_audit_event")).toHaveLength(0);
  });

  it("a mixed batch: each command is decided on its own", async () => {
    const rs = await results([
      normal(OP),
      recovery({ id: OP2 }),
      recovery({ id: OP3, command: "TRANSFER_STOCK" }),
    ]);
    expect(rs).toEqual([
      { id: OP, success: true },
      { id: OP2, success: true },
      expect.objectContaining({
        id: OP3,
        code: "recovery_not_supported",
        success: false,
      }),
    ]);
    expect(auditEvents()).toEqual([
      "LEGACY_QUEUE_RECOVERY_ATTEMPTED",
      "LEGACY_QUEUE_RECOVERY_COMPLETED",
    ]);
  });
});

// ─── stable error codes ───────────────────────────────────────────────────────

describe("a recovery command's database errors become STABLE codes", () => {
  const fail = (code: string, message: string, details?: string | null) => ({
    code,
    message,
    ...(details !== undefined ? { details } : {}),
  });
  async function run(
    error: unknown,
    command: Record<string, unknown> = recovery(),
  ) {
    state.rpcResult = { data: null, error };
    return (await results([command]))[0];
  }
  const outcomeAudit = () =>
    calls("log_audit_event")[1]?.[1] as
      | { p_event_type: string; p_payload: Record<string, unknown> }
      | undefined;

  it.each([
    [
      "23505 with DETAIL 'sync_conflict' (the database's own verdict), whatever the message says",
      fail("23505", "A totally different wording.", "sync_conflict"),
      "idempotency_conflict",
    ],
    [
      "23505 with the 'Sync conflict:' message and no DETAIL (a database that predates the marker)",
      fail(
        "23505",
        "Sync conflict: this sale id is already used by another shop or user. The sale was not recorded.",
      ),
      "idempotency_conflict",
    ],
    [
      "the sale item id conflict record_sale raises (23505 + DETAIL 'sync_conflict')",
      fail(
        "23505",
        "Sync conflict: this sale item id is already used by another sale. The sale was not recorded.",
        "sync_conflict",
      ),
      "idempotency_conflict",
    ],
    [
      "a raw unique violation (23505, no marker)",
      fail(
        "23505",
        'duplicate key value violates unique constraint "sale_items_pkey"',
        "Key (id)=(x) already exists.",
      ),
      "duplicate_key",
    ],
    [
      "P0001 raise_exception (a business rule)",
      fail("P0001", "Insufficient stock (available: 0, requested: 1)"),
      "rejected",
    ],
    [
      "P0002 no_data_found",
      fail("P0002", "Product x not found in this shop"),
      "rejected",
    ],
    [
      "22023 invalid parameter",
      fail("22023", "Invalid return: select the sale"),
      "rejected",
    ],
    [
      "22P02 invalid text representation",
      fail("22P02", "invalid input syntax for type uuid"),
      "rejected",
    ],
    [
      "23503 foreign key violation",
      fail("23503", "violates foreign key constraint"),
      "rejected",
    ],
    [
      "23514 check violation",
      fail("23514", "violates check constraint"),
      "rejected",
    ],
    [
      "23502 not-null violation",
      fail("23502", "null value in column"),
      "rejected",
    ],
  ])("%s -> %s", async (_label, error, code) => {
    const r = await run(error);
    expect(r).toMatchObject({ id: OP, success: false, code });
    expect(r.transient).toBeUndefined();
  });

  it("42501 keeps its own code (not_authorized); 'Unauthenticated' stays transient with no code", async () => {
    expect(
      await run(fail("42501", "Not authorized for this shop")),
    ).toMatchObject({
      success: false,
      code: "not_authorized",
    });
    const gone = await run(fail("42501", "Unauthenticated"));
    expect(gone).toMatchObject({ success: false, transient: true });
    expect(gone.code).toBeUndefined();
  });

  it.each([
    ["40P01 deadlock", fail("40P01", "deadlock detected")],
    [
      "57014 statement timeout",
      fail("57014", "canceling statement due to statement timeout"),
    ],
    [
      "40001 serialization failure",
      fail("40001", "could not serialize access"),
    ],
  ])("%s is infrastructure: transient, with no code", async (_l, error) => {
    const r = await run(error);
    expect(r).toMatchObject({ success: false, transient: true });
    expect(r.code).toBeUndefined();
  });

  it("an unexpected exception (timeout) is transient with no code", async () => {
    rpc.mockImplementation(async (name: string) => {
      if (name === "log_audit_event") return { data: null, error: null };
      throw new Error("RPC timeout");
    });
    const [r] = await results([recovery()]);
    expect(r).toMatchObject({ success: false, transient: true });
    expect(r.code).toBeUndefined();
  });

  it("an unrecognised SQLSTATE gets no code (the client then falls back to attempts)", async () => {
    const r = await run(fail("XX000", "internal error"));
    expect(r.success).toBe(false);
    expect(r.code).toBeUndefined();
    expect(r.transient).toBeUndefined();
  });

  it("works for every recoverable command (here the return RPC)", async () => {
    const r = await run(
      fail(
        "23505",
        "Sync conflict: this return id is already used by another shop or user. The return was not processed.",
        "sync_conflict",
      ),
      recovery({
        command: "PROCESS_CUSTOMER_RETURN",
        payload: {
          return: {
            id: "33333333-3333-4333-8333-333333333361",
            shop_id: SHOP,
            sale_id: "33333333-3333-4333-8333-333333333362",
            sale_item_id: "33333333-3333-4333-8333-333333333363",
            product_id: "33333333-3333-4333-8333-333333333333",
            quantity: 1,
          },
        },
      }),
    );
    expect(r).toMatchObject({ success: false, code: "idempotency_conflict" });
  });

  it("the outcome audit row is derived from the CODE: a conflict is flagged, a raw duplicate and a rejection are not", async () => {
    await run(fail("23505", "x", "sync_conflict"));
    expect(outcomeAudit()!.p_payload).toMatchObject({
      code: "idempotency_conflict",
      conflict: true,
    });
    rpc.mockClear();
    await run(fail("23505", "duplicate key value violates unique constraint"));
    expect(outcomeAudit()!.p_payload).toMatchObject({
      code: "duplicate_key",
      conflict: false,
    });
    rpc.mockClear();
    // a message that LOOKS like a conflict but has another code is not one
    await run(fail("P0001", "Sync conflict: pretending"));
    expect(outcomeAudit()!.p_payload).toMatchObject({
      code: "rejected",
      conflict: false,
    });
  });
});

describe("ordinary commands never receive a structured code (results unchanged)", () => {
  const normal = {
    id: OP,
    owner_user_id: USER,
    command: "RECORD_SALE",
    payload: salePayload(),
    created_at: "2026-11-12T08:00:00.000Z",
  };
  it.each([
    [
      "a creator-scoped conflict",
      { code: "23505", message: "Sync conflict: x", details: "sync_conflict" },
    ],
    [
      "a raw unique violation",
      { code: "23505", message: "duplicate key value" },
    ],
    ["a business rejection", { code: "P0001", message: "Insufficient stock" }],
  ])("%s", async (_l, error) => {
    state.rpcResult = { data: null, error };
    const [r] = await results([normal]);
    expect(r.success).toBe(false);
    expect(r).not.toHaveProperty("code");
  });
});
