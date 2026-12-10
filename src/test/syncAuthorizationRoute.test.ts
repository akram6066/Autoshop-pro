/**
 * POST /api/sync authorization outcomes (Phase 1b):
 *
 *   * confirmed non-member        -> 403 { code: "not_a_member" } (permanent)
 *   * membership lookup failed    -> 503 (temporary; never "not a member")
 *   * RPC 42501 refusal           -> result { code: "not_authorized" } with an
 *                                    accurate message (never friendlyError's
 *                                    "owner permissions" text)
 *   * RPC 42501 "Unauthenticated" -> transient (session lost mid-request)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const rpc = vi.fn();
const membershipSingle = vi.fn();
const mockSupabase = {
  rpc,
  from: vi.fn(() => ({
    select: () => ({
      eq: () => ({ eq: () => ({ single: membershipSingle }) }),
    }),
  })),
};

vi.mock("@/lib/api/with-auth", () => ({
  withAuth:
    (handler: (req: unknown, ctx: unknown) => Promise<Response>) =>
    (req: unknown) =>
      handler(req, { user: { id: USER_ID }, supabase: mockSupabase }),
}));
vi.mock("@/lib/api/rate-limit", () => ({
  enforceRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/api/logger", () => ({
  logRequest: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const USER_ID = "00000000-0000-4000-8000-000000000001";
const SHOP_ID = "11111111-1111-4111-8111-111111111111";
const QUEUE_ID = "22222222-2222-4222-8222-222222222222";

async function post() {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        shop_id: SHOP_ID,
        commands: [
          {
            id: QUEUE_ID,
            owner_user_id: USER_ID,
            command: "RECORD_SALE",
            payload: { sale: {}, items: [] },
            created_at: "2026-11-13T08:00:00.000Z",
          },
        ],
      }),
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: null });
  membershipSingle.mockReset();
  membershipSingle.mockResolvedValue({ data: { role: "staff" }, error: null });
});

describe("membership check", () => {
  it.each([
    [
      "no row (PGRST116)",
      { data: null, error: { code: "PGRST116", message: "0 rows" } },
    ],
    ["no row (no error object)", { data: null, error: null }],
  ])(
    "a confirmed non-member gets 403 not_a_member, and no RPC runs: %s",
    async (_l, result) => {
      membershipSingle.mockResolvedValue(result);
      const r = await post();
      expect(r).toEqual({
        status: 403,
        body: {
          error: "You are no longer a member of this shop.",
          code: "not_a_member",
        },
      });
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it("a FAILED membership lookup is a temporary 503, never not_a_member", async () => {
    membershipSingle.mockResolvedValue({
      data: null,
      error: {
        code: "57014",
        message: "canceling statement due to statement timeout",
      },
    });
    const r = await post();
    expect(r.status).toBe(503);
    expect(r.body.code).toBeUndefined();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("RPC-level 42501", () => {
  const rpcDenied = (message: string) =>
    rpc.mockResolvedValue({ data: null, error: { code: "42501", message } });

  it.each([
    "Not authorized for this shop",
    "Not authorized",
    "Not authorized for destination shop",
    "Customer does not belong to this shop",
    "Only owners can delete products",
  ])(
    "'%s' is permanent (not_authorized) and reported as the RPC said it",
    async (message) => {
      rpcDenied(message);
      const r = await post();
      expect(r.status).toBe(200);
      expect(r.body.results).toEqual([
        {
          id: QUEUE_ID,
          success: false,
          code: "not_authorized",
          error: message,
        },
      ]);
    },
  );

  it("an unrecognised 42501 message is replaced by a generic, accurate one (no SQL leak, no owner-permission text)", async () => {
    rpcDenied('permission denied for table "products"');
    const r = await post();
    expect(r.body.results).toEqual([
      {
        id: QUEUE_ID,
        success: false,
        code: "not_authorized",
        error: "You are not allowed to do this in this shop.",
      },
    ]);
  });

  it("'Unauthenticated' (session lost mid-request) stays temporary", async () => {
    rpcDenied("Unauthenticated");
    const r = await post();
    expect(r.body.results).toEqual([
      {
        id: QUEUE_ID,
        success: false,
        transient: true,
        error: "Your session expired. This will sync after you sign in again.",
      },
    ]);
  });

  it("never returns friendlyError's misleading owner-permission message for a 42501", async () => {
    for (const m of [
      "Not authorized for this shop",
      "Unauthenticated",
      "permission denied",
    ]) {
      rpcDenied(m);
      const r = await post();
      expect(JSON.stringify(r.body)).not.toMatch(/owner permissions/i);
    }
  });

  it("other RPC errors are unchanged (e.g. a business rejection keeps its message and no code)", async () => {
    rpc.mockResolvedValue({
      data: null,
      error: { code: "P0001", message: "Insufficient stock" },
    });
    const r = await post();
    expect(r.body.results).toEqual([
      { id: QUEUE_ID, success: false, error: "Not enough stock for this sale" },
    ]);
  });
});
