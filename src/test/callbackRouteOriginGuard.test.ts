/**
 * BE-16 defence in depth: the callback route re-checks the final redirect
 * target. Even if safeNextPath were ever wrong again (it was: dot-segments
 * normalised to "//evil.com"), the route must not redirect off this origin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { safeNextPath } = vi.hoisted(() => ({ safeNextPath: vi.fn() }));

// Partial mock: only safeNextPath is forced to misbehave; the recovery helpers
// the route also imports stay real.
vi.mock("@/lib/auth/callback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/callback")>()),
  safeNextPath,
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      exchangeCodeForSession: vi.fn(async () => ({ data: {}, error: null })),
      verifyOtp: vi.fn(async () => ({ data: {}, error: null })),
      setSession: vi.fn(async () => ({ data: {}, error: null })),
    },
  })),
}));

import { GET } from "@/app/api/auth/callback/route";

const ORIGIN = "https://app.example.com";
const call = () =>
  GET(new NextRequest(`${ORIGIN}/api/auth/callback?code=abc&next=/x`));
const location = (res: Response) =>
  new URL(res.headers.get("location") as string);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-123";
});

describe("callback route origin guard", () => {
  it.each(["//evil.com", "https://evil.com/x", "//evil.com/aaaaaaaaaa?q=1"])(
    "falls back to /dashboard when the helper returns %j",
    async (bad) => {
      safeNextPath.mockReturnValue(bad);
      const res = await call();
      expect(res.status).toBe(307);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/dashboard");
    },
  );

  it("control: a same-origin target is honoured", async () => {
    safeNextPath.mockReturnValue("/setup?plan=pro");
    const res = await call();
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname + location(res).search).toBe(
      "/setup?plan=pro",
    );
  });
});
