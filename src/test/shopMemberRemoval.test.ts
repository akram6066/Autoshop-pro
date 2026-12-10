// @vitest-environment node
/**
 * API regression tests: owners remove staff from their own shop only; the
 * retired password-reset / account-delete endpoints never touch Supabase Auth.
 *
 * The database rules themselves (co-owner / platform-admin protection, profile
 * repointing, atomicity) are covered by tests/db/staffRemovalScope.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const {
  authAdmin,
  adminFrom,
  adminDb,
  logEvent,
  enforceRateLimit,
  rpc,
  getUser,
} = vi.hoisted(() => {
  const authAdmin = {
    deleteUser: vi.fn(),
    updateUserById: vi.fn(),
    createUser: vi.fn(),
  };
  const adminFrom = vi.fn();
  return {
    authAdmin,
    adminFrom,
    adminDb: vi.fn(() => ({ from: adminFrom, auth: { admin: authAdmin } })),
    logEvent: vi.fn(async (_opts: Record<string, unknown>) => undefined),
    enforceRateLimit: vi.fn(
      async (..._args: unknown[]): Promise<Response | null> => null,
    ),
    rpc: vi.fn(),
    getUser: vi.fn(),
  };
});

vi.mock("@/lib/admin/db", () => ({ adminDb }));
vi.mock("@/lib/admin/logger", () => ({ logEvent, logAdminAction: vi.fn() }));
vi.mock("@/lib/api/logger", () => ({ logRequest: vi.fn() }));
vi.mock("@/lib/api/rate-limit", () => ({ enforceRateLimit }));
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: vi.fn(async () => ({ auth: { getUser }, rpc })),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

const OWNER = "00000000-0000-4000-8000-000000000001";
const STAFF = "00000000-0000-4000-8000-000000000002";
const SHOP_A = "00000000-0000-4000-8000-000000000010";

function signedInAs(id: string | null) {
  getUser.mockResolvedValue(
    id
      ? { data: { user: { id } }, error: null }
      : { data: { user: null }, error: { message: "Auth session missing" } },
  );
}

function post(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function callRemove(body: unknown) {
  const { POST } = await import("@/app/api/shop/members/remove/route");
  const res = await POST(post("/api/shop/members/remove", body));
  return { status: res.status, json: await res.json() };
}

function expectNoServiceRoleOrAuthAdmin() {
  expect(adminDb).not.toHaveBeenCalled();
  expect(adminFrom).not.toHaveBeenCalled();
  expect(authAdmin.deleteUser).not.toHaveBeenCalled();
  expect(authAdmin.updateUserById).not.toHaveBeenCalled();
  expect(authAdmin.createUser).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("STAFF_REMOVAL_ENABLED", "true");
  enforceRateLimit.mockResolvedValue(null);
  signedInAs(OWNER);
  rpc.mockResolvedValue({ data: null, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ─── POST /api/shop/members/remove ────────────────────────────────────────────

describe("POST /api/shop/members/remove — rollout gate", () => {
  it.each([[undefined], [""], ["false"], ["TRUE"], ["1"]])(
    "U0: STAFF_REMOVAL_ENABLED=%s -> 503, no RPC",
    async (value) => {
      if (value === undefined)
        vi.stubEnv("STAFF_REMOVAL_ENABLED", undefined as unknown as string);
      else vi.stubEnv("STAFF_REMOVAL_ENABLED", value);
      const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
      expect(r.status).toBe(503);
      expect(rpc).not.toHaveBeenCalled();
      expectNoServiceRoleOrAuthAdmin();
    },
  );

  it("U0b: gate does not bypass authentication (401 first)", async () => {
    vi.stubEnv("STAFF_REMOVAL_ENABLED", "false");
    signedInAs(null);
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r.status).toBe(401);
  });
});

describe("POST /api/shop/members/remove", () => {
  it("U1: unauthenticated -> 401, no RPC", async () => {
    signedInAs(null);
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r.status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
    expectNoServiceRoleOrAuthAdmin();
  });

  it("U2: invalid body -> 400, no RPC", async () => {
    for (const body of [
      { shop_id: "not-a-uuid", user_id: STAFF },
      { shop_id: SHOP_A },
      "not json",
    ]) {
      const r = await callRemove(body);
      expect(r.status).toBe(400);
    }
    expect(rpc).not.toHaveBeenCalled();
    expectNoServiceRoleOrAuthAdmin();
  });

  it("U3: rate limited -> 429, no RPC", async () => {
    enforceRateLimit.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Too many requests" }), {
        status: 429,
      }),
    );
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r.status).toBe(429);
    expect(rpc).not.toHaveBeenCalled();
    expectNoServiceRoleOrAuthAdmin();
  });

  it("U4: success -> 200; one RPC on the caller's own session with exact args", async () => {
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r).toEqual({ status: 200, json: { ok: true } });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("remove_staff_member", {
      p_shop_id: SHOP_A,
      p_user_id: STAFF,
    });
    expectNoServiceRoleOrAuthAdmin();
    // The trigger writes the audit row; the route writes no extra log.
    expect(logEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["caller is not an owner", "Only shop owners can remove members"],
    ["target is a co-owner", "Shop owners cannot be removed"],
    [
      "target is a platform admin",
      "Platform administrators cannot be removed by shop owners",
    ],
  ])(
    "U5: 42501 (%s) -> 403 with the database message",
    async (_label, message) => {
      rpc.mockResolvedValueOnce({
        data: null,
        error: { code: "42501", message },
      });
      const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
      expect(r).toEqual({ status: 403, json: { error: message } });
      expectNoServiceRoleOrAuthAdmin();
    },
  );

  it("U6: P0002 (not a member) -> 404", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: "P0002",
        message: "This user is not a member of this shop",
      },
    });
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r).toEqual({
      status: 404,
      json: { error: "This user is not a member of this shop" },
    });
  });

  it("U7: 22023 (self-removal) -> 400", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: "22023",
        message: "You cannot remove yourself from the shop",
      },
    });
    const r = await callRemove({ shop_id: SHOP_A, user_id: OWNER });
    expect(r).toEqual({
      status: 400,
      json: { error: "You cannot remove yourself from the shop" },
    });
  });

  it("U8: unknown database error -> 500 with a generic message (no SQL leaked)", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: "XX000",
        message: 'relation "public.shop_members" does not exist',
      },
    });
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r.status).toBe(500);
    expect(r.json.error).toBe(
      "Could not remove this member. Please try again.",
    );
    expect(JSON.stringify(r.json)).not.toMatch(/relation|shop_members/);
    spy.mockRestore();
  });

  it("U8b: unexpected message on a mapped code is replaced with a generic one", async () => {
    rpc.mockResolvedValueOnce({
      data: null,
      error: {
        code: "42501",
        message: "permission denied for function remove_staff_member",
      },
    });
    const r = await callRemove({ shop_id: SHOP_A, user_id: STAFF });
    expect(r).toEqual({
      status: 403,
      json: { error: "You are not allowed to remove this member." },
    });
  });
});

// ─── Retired endpoints ────────────────────────────────────────────────────────

describe.each([
  [
    "/api/admin/reset-staff-password",
    "@/app/api/admin/reset-staff-password/route",
    { shop_id: SHOP_A, user_id: STAFF, new_password: "hunter2hunter2" },
  ],
  [
    "/api/admin/delete-staff",
    "@/app/api/admin/delete-staff/route",
    { shop_id: SHOP_A, user_id: STAFF },
  ],
])("retired %s", (path, modulePath, body) => {
  it("U9/U10: signed-in owner -> 410; no Auth admin, no RPC, no writes, no admin_logs entry", async () => {
    const { POST } = (await import(modulePath)) as {
      POST: (r: NextRequest) => Promise<Response>;
    };
    const res = await POST(post(path, body));
    expect(res.status).toBe(410);
    expect((await res.json()).error).toBeTruthy();
    expectNoServiceRoleOrAuthAdmin();
    expect(rpc).not.toHaveBeenCalled();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("U11: unauthenticated -> 401; Supabase Auth admin never called", async () => {
    signedInAs(null);
    const { POST } = (await import(modulePath)) as {
      POST: (r: NextRequest) => Promise<Response>;
    };
    const res = await POST(post(path, body));
    expect(res.status).toBe(401);
    expectNoServiceRoleOrAuthAdmin();
  });
});
