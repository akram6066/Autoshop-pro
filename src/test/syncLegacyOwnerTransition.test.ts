// @vitest-environment node
/**
 * TEMPORARY legacy-client window for POST /api/sync
 * (src/app/api/sync/_lib/legacyOwner.ts). Delete this file together with that
 * module when the window is closed.
 *
 *   * off unless SYNC_LEGACY_OWNER_UNTIL names a near-future date (fail closed)
 *   * inside the window a command with NO owner_user_id runs as the caller
 *   * an EXPLICIT owner that differs from the caller is refused, always
 *   * a legacy command whose payload names another actor is refused
 *   * the log is one aggregate line per request and never carries a payload
 *
 * The clock is never frozen: every date below is computed from "now".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  LEGACY_OWNER_ENV,
  MAX_LEGACY_WINDOW_MS,
  legacyOwnerStatus,
  payloadNamesAnotherActor,
} from "@/app/api/sync/_lib/legacyOwner";

const USER = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";
const SHOP = "11111111-1111-4111-8111-111111111111";
const CMD_1 = "22222222-2222-4222-8222-222222222221";
const CMD_2 = "22222222-2222-4222-8222-222222222222";
const CMD_3 = "22222222-2222-4222-8222-222222222223";
const SECRET = "Sensitive Customer Name";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
const membershipQuery = () => ({
  select: () => ({
    eq: () => ({
      eq: () => ({
        single: async () => ({ data: { role: "staff" }, error: null }),
      }),
    }),
  }),
});
const supabase = { rpc, from: () => membershipQuery() };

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

const DAY = 24 * 60 * 60 * 1000;
/** An ISO date `ms` from now (negative = past). */
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

type Result = {
  id: string;
  success: boolean;
  error?: string;
  code?: string;
};

async function post(commands: Array<Record<string, unknown>>) {
  const { POST } = await import("@/app/api/sync/route");
  const res = await POST(
    new NextRequest("http://localhost/api/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        shop_id: SHOP,
        commands: commands.map((c, i) => ({
          id: [CMD_1, CMD_2, CMD_3][i],
          command: "MANAGE_CUSTOMER",
          payload: {
            op: "UPDATE",
            customer: { id: CMD_1, shop_id: SHOP, name: SECRET },
          },
          created_at: "2026-11-12T08:00:00.000Z",
          ...c,
        })),
      }),
    }),
  );
  return ((await res.json()) as { results: Result[] }).results;
}
const one = async (cmd: Record<string, unknown>) => (await post([cmd]))[0];

const REFUSED = expect.objectContaining({
  success: false,
  code: "owner_mismatch",
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: null, error: null });
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv(LEGACY_OWNER_ENV, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

// ─── the window itself (pure) ────────────────────────────────────────────────

describe("legacyOwnerStatus: fails closed", () => {
  const now = new Date("2026-11-14T12:00:00.000Z");

  it.each([
    ["unset", undefined, "disabled"],
    ["empty", "", "disabled"],
    ["blank", "   ", "disabled"],
    ["not a date", "soon", "invalid"],
    ["a flag instead of a date", "true", "invalid"],
    ["already past", "2026-11-14T11:59:59.000Z", "expired"],
    ["exactly now", "2026-11-14T12:00:00.000Z", "expired"],
    [
      "a year away (forgotten far-future date)",
      "2027-11-14T12:00:00Z",
      "too_far",
    ],
    ["just over 60 days away", "2027-01-13T12:00:01Z", "too_far"],
  ])("%s -> off (%s)", (_l, raw, reason) => {
    expect(legacyOwnerStatus(now, raw)).toMatchObject({
      active: false,
      reason,
    });
  });

  it.each([
    ["tomorrow", "2026-11-15T12:00:00Z"],
    ["with whitespace", "  2026-12-15T00:00:00Z  "],
    ["a plain date", "2026-12-15"],
    ["exactly 60 days away", "2027-01-13T12:00:00Z"],
  ])("%s -> on", (_l, raw) => {
    expect(legacyOwnerStatus(now, raw)).toMatchObject({
      active: true,
      reason: "active",
    });
  });

  it("reads the environment variable by default", () => {
    vi.stubEnv(LEGACY_OWNER_ENV, inMs(7 * DAY));
    expect(legacyOwnerStatus().active).toBe(true);
    vi.stubEnv(LEGACY_OWNER_ENV, inMs(-DAY));
    expect(legacyOwnerStatus().active).toBe(false);
    expect(MAX_LEGACY_WINDOW_MS).toBe(60 * DAY);
  });
});

describe("payloadNamesAnotherActor", () => {
  const sale = (user_id: unknown) => ({
    command: "RECORD_SALE",
    payload: { sale: { id: CMD_1, user_id }, items: [] },
  });

  it("is true only for a valid user id that is not the caller", () => {
    expect(payloadNamesAnotherActor(sale(OTHER), USER)).toBe(true);
    expect(payloadNamesAnotherActor(sale(OTHER.toUpperCase()), USER)).toBe(
      true,
    );
    expect(payloadNamesAnotherActor(sale(USER), USER)).toBe(false);
    expect(payloadNamesAnotherActor(sale(USER.toUpperCase()), USER)).toBe(
      false,
    );
  });

  it("ignores a missing, empty, or malformed hint (it can only refuse, never authorise)", () => {
    for (const hint of [undefined, null, "", "not-a-uuid", 42, {}]) {
      expect(payloadNamesAnotherActor(sale(hint), USER)).toBe(false);
    }
    expect(
      payloadNamesAnotherActor({ command: "RECORD_SALE", payload: {} }, USER),
    ).toBe(false);
  });

  it("reads each command's own actor field, and none for other commands", () => {
    const at = (command: string, key: string) => ({
      command,
      payload: { [key]: { user_id: OTHER } },
    });
    expect(
      payloadNamesAnotherActor(at("RECORD_CUSTOMER_PAYMENT", "payment"), USER),
    ).toBe(true);
    expect(
      payloadNamesAnotherActor(at("RECORD_STOCK_MOVEMENT", "movement"), USER),
    ).toBe(true);
    expect(
      payloadNamesAnotherActor(
        at("RECORD_INVENTORY_MOVEMENT", "movement"),
        USER,
      ),
    ).toBe(true);
    expect(
      payloadNamesAnotherActor(at("MANAGE_CUSTOMER", "customer"), USER),
    ).toBe(false);
  });
});

// ─── /api/sync with the window closed (the default) ──────────────────────────

describe("window closed", () => {
  it.each([
    ["unset", ""],
    ["expired", () => inMs(-DAY)],
    ["unparsable", "tomorrow-ish"],
    ["too far away", () => inMs(400 * DAY)],
  ])(
    "a command without an owner is refused and never executed (%s)",
    async (_l, env) => {
      vi.stubEnv(LEGACY_OWNER_ENV, typeof env === "function" ? env() : env);
      expect(await one({})).toEqual(REFUSED);
      expect(await one({ owner_user_id: null })).toEqual(REFUSED);
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it("logs the refusal as one aggregate line without the payload", async () => {
    await post([{}, { owner_user_id: USER }]);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(warn.mock.calls[0]);
    expect(text).toMatch(/1\/2 command\(s\) without owner_user_id refused/);
    expect(text).toContain('"window":"disabled"');
    expect(text).not.toContain(SECRET);
  });

  it("an owned, matching command still runs", async () => {
    expect(await one({ owner_user_id: USER })).toEqual({
      id: CMD_1,
      success: true,
    });
    expect(warn).not.toHaveBeenCalled(); // nothing legacy -> nothing logged
  });
});

// ─── /api/sync with the window open ──────────────────────────────────────────

describe("window open", () => {
  beforeEach(() => vi.stubEnv(LEGACY_OWNER_ENV, inMs(14 * DAY)));

  it("a command without an owner (missing or null) runs as the caller", async () => {
    expect(await one({})).toEqual({ id: CMD_1, success: true });
    expect(await one({ owner_user_id: null })).toEqual({
      id: CMD_1,
      success: true,
    });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("a matching owner runs", async () => {
    expect(await one({ owner_user_id: USER })).toEqual({
      id: CMD_1,
      success: true,
    });
  });

  it("an EXPLICIT mismatching owner is still refused and never executed", async () => {
    expect(await one({ owner_user_id: OTHER })).toEqual(REFUSED);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("a legacy sale stamped with another user is refused; one stamped with the caller runs", async () => {
    const sale = (user_id: string) => ({
      command: "RECORD_SALE",
      payload: { sale: { id: CMD_1, shop_id: SHOP, user_id }, items: [] },
    });
    // (the route fires a refresh_sales_summary after any batch with a sale)
    const recorded = () =>
      rpc.mock.calls.filter(([name]) => name === "record_sale").length;
    expect(await one(sale(OTHER))).toEqual(REFUSED);
    expect(recorded()).toBe(0);
    expect(await one(sale(USER))).toEqual({ id: CMD_1, success: true });
    expect(recorded()).toBe(1);
  });

  it("a mixed batch is decided command by command: only the right ones run", async () => {
    const results = await post([
      {}, // legacy -> runs as the caller
      { owner_user_id: OTHER }, // explicit mismatch -> refused
      { owner_user_id: USER }, // matching -> runs
    ]);
    expect(results).toEqual([
      { id: CMD_1, success: true },
      REFUSED,
      { id: CMD_3, success: true },
    ]);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("logs one aggregate line (count and window only), never the payload", async () => {
    await post([{}, {}, { owner_user_id: USER }]);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(warn.mock.calls[0]);
    expect(text).toMatch(/2\/3 command\(s\) without owner_user_id accepted/);
    expect(text).toContain('"window":"active"');
    expect(text).toContain(SHOP);
    expect(text).not.toContain(SECRET);
  });

  it("closing the window (past date) takes effect immediately for the next request", async () => {
    expect(await one({})).toEqual({ id: CMD_1, success: true });
    vi.stubEnv(LEGACY_OWNER_ENV, inMs(-1000));
    expect(await one({})).toEqual(REFUSED);
  });
});
