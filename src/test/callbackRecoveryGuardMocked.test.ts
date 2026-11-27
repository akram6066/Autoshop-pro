/**
 * The origin guard wraps the FINAL redirect target, not just `next`. Here the
 * update-password path constant is forced to an off-origin value, so the only
 * thing standing between a recovery user and an off-site redirect is the guard:
 *   - the initial redirect built from `next`, and
 *   - the Location header succeed() rewrites for a verified recovery.
 * Both must fall back to /dashboard on our origin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const verifyOtp = vi.fn();
vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      verifyOtp,
      exchangeCodeForSession: vi.fn(),
      setSession: vi.fn(),
    },
  })),
}));
vi.mock("@/lib/auth/callback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/callback")>()),
  UPDATE_PASSWORD_PATH: "//evil.com/update-password",
}));

import { GET } from "@/app/api/auth/callback/route";

const ORIGIN = "https://app.example.com";
const call = (qs: string) =>
  GET(new NextRequest(`${ORIGIN}/api/auth/callback?${qs}`));
const location = (res: Response) => new URL(res.headers.get("location")!);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://x.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
  verifyOtp.mockResolvedValue({
    data: { user: { id: "u1" }, session: {} },
    error: null,
  });
});

describe("recovery target is guarded even if the update-password path were wrong", () => {
  it("a verified recovery never redirects off our origin", async () => {
    const res = await call("token_hash=t&type=recovery&next=/update-password");
    expect(res.status).toBe(307);
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname).toBe("/dashboard");
  });
});
