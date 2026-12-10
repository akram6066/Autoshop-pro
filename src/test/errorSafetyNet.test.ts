/**
 * The global error safety net: customers must never see raw technical text,
 * and a throwing API handler must never leak its error.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { friendlyError, looksTechnical } from "@/lib/api/errors";

const GENERIC = "Something went wrong. Please try again.";

describe("friendlyError never shows technical text", () => {
  it.each([
    "TypeError: Cannot read properties of undefined (reading 'id')",
    "undefined is not an object (evaluating 'a.b')",
    "fetch failed",
    "getaddrinfo ENOTFOUND tbirpvztkbkajbwdquaz.supabase.co",
    "name resolution failed",
    "connect ECONNREFUSED 127.0.0.1:54321",
    "Unexpected token < in JSON at position 0",
    "500 Internal Server Error",
    "HTTP 502 Bad Gateway",
    "Request to https://api.example.com/v1/pay failed",
    "Error at handler (C:\app\src\route.ts:42:9)",
    "    at Object.run (/var/task/src/app/api/x.ts:10:3)",
    'new row violates row-level security policy for table "sales"',
    'relation "public.sales" does not exist',
    "Invalid API key sb_secret_N7UND0UgjKTVK",
    "JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc",
  ])("hides: %s", (raw) => {
    expect(looksTechnical(raw)).toBe(true);
    const shown = friendlyError(new Error(raw));
    expect(shown).not.toBe(raw);
    expect(shown).not.toMatch(/supabase|127\.0\.0\.1|TypeError|\.ts|https?:/i);
  });

  it("falls back to the generic message for unknown technical errors", () => {
    expect(friendlyError(new Error("TypeError: x is not a function"))).toBe(
      GENERIC,
    );
    expect(friendlyError(undefined)).toBe(GENERIC);
    expect(friendlyError({})).toBe(GENERIC);
  });

  it("keeps plain business messages written for customers", () => {
    for (const msg of [
      "Invalid sale: the amount paid cannot exceed the sale total.",
      "Selected location does not belong to this shop",
      "Enter a valid quantity",
    ]) {
      expect(looksTechnical(msg)).toBe(false);
      expect(friendlyError(new Error(msg))).toBe(msg);
    }
  });
});

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  logEvent: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({
    auth: { getUser: mocks.getUser },
  }),
}));
vi.mock("@/lib/admin/logger", () => ({ logEvent: mocks.logEvent }));

describe("withAuth catch-all", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({
      data: { user: { id: "u1" } },
      error: null,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("returns a generic 500 and logs the real error when a handler throws", async () => {
    const { withAuth } = await import("@/lib/api/with-auth");
    const route = withAuth(async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:5432 secret=abc");
    });
    const res = await route(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: GENERIC });
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.5|secret/);
    expect(mocks.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error" }),
    );
  });

  it("passes a normal response through untouched", async () => {
    const { withAuth } = await import("@/lib/api/with-auth");
    const route = withAuth(async () => Response.json({ ok: true }));
    const res = await route(new NextRequest("http://localhost/api/x"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
