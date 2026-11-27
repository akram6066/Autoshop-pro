/**
 * BE-16 (hotfix): the post-sign-in destination can never leave this origin.
 *
 * Production's old check (`startsWith("/") && !startsWith("//")`) accepted
 * "/\evil.com", which a browser resolves to https://evil.com/. The pure cases
 * below are taken from authCallbackSecurity.test.ts; the route cases prove
 * /api/auth/callback actually uses safeNextPath.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const exchangeCodeForSession = vi.fn();
const verifyOtp = vi.fn();
const setSession = vi.fn();
vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: { exchangeCodeForSession, verifyOtp, setSession },
  })),
}));

import { GET } from "@/app/api/auth/callback/route";
import { safeNextPath } from "@/lib/auth/callback";

const ORIGIN = "https://app.example.com";

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-123";
  exchangeCodeForSession.mockResolvedValue({ data: {}, error: null });
  verifyOtp.mockResolvedValue({ data: {}, error: null });
  setSession.mockResolvedValue({ data: {}, error: null });
});

// Built with String.fromCharCode so the test source holds no literal backslash
// or control characters to be mis-read.
const BS = String.fromCharCode(92);
const TAB = String.fromCharCode(9);
const NL = String.fromCharCode(10);
const NUL = String.fromCharCode(0);

describe("safeNextPath", () => {
  const unsafe: Array<[string, string]> = [
    ["backslash after slash", `/${BS}evil.com`],
    ["slash backslash slash", `/${BS}/evil.com`],
    ["protocol-relative", "//evil.com"],
    ["absolute https", "https://evil.com"],
    ["javascript scheme", "javascript:alert(1)"],
    ["tab between slashes", `/${TAB}/evil.com`],
    ["newline between slashes", `/${NL}/evil.com`],
    ["NUL byte", `/dashboard${NUL}`],
    ["encoded backslash", "/%5Cevil.com"],
    ["encoded backslash lowercase", "/%5cevil.com"],
    ["encoded double slash", "/%2F/evil.com"],
    ["encoded tab", "/%09/evil.com"],
    ["encoded newline", "/%0a/evil.com"],
    ["malformed percent escape", "/%E0%A4%A"],
    ["no leading slash", "dashboard"],
    ["empty", ""],
    ["leading whitespace", " /dashboard"],
  ];
  it.each(unsafe)("rejects %s", (_n, value) => {
    expect(safeNextPath(value, ORIGIN)).toBe("/dashboard");
  });

  it("uses the supplied fallback", () => {
    expect(safeNextPath(`/${BS}evil.com`, ORIGIN, "/setup")).toBe("/setup");
    expect(safeNextPath(null, ORIGIN, "/setup")).toBe("/setup");
  });

  it.each([
    ["/dashboard", "/dashboard"],
    ["/setup?plan=pro", "/setup?plan=pro"],
    ["/billing?plan=pro&interval=annual", "/billing?plan=pro&interval=annual"],
    ["/update-password", "/update-password"],
    ["/a/b#frag", "/a/b#frag"],
  ])("keeps the same-origin path %s", (value, expected) => {
    expect(safeNextPath(value, ORIGIN)).toBe(expected);
  });

  it("the resolved destination is always on the request origin", () => {
    for (const [, v] of unsafe) {
      const out = safeNextPath(v, ORIGIN);
      expect(new URL(out, ORIGIN).origin).toBe(ORIGIN);
    }
  });

  it("documents the bug being fixed: the old check accepted the backslash payload and it resolves off-origin", () => {
    const payload = `/${BS}evil.com`;
    const oldCheck = payload.startsWith("/") && !payload.startsWith("//");
    expect(oldCheck).toBe(true);
    expect(new URL(payload, ORIGIN).origin).not.toBe(ORIGIN);
  });
});

describe("GET /api/auth/callback uses safeNextPath", () => {
  const call = (qs: string) =>
    GET(new NextRequest(`${ORIGIN}/api/auth/callback?${qs}`));
  const location = (res: Response) =>
    new URL(res.headers.get("location") as string);

  it("never redirects off-origin through a backslash `next` (code flow)", async () => {
    const res = await call(
      `code=abc&next=${encodeURIComponent(`/${BS}evil.com`)}`,
    );
    expect(res.status).toBe(307);
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname).toBe("/dashboard");
  });

  it.each([
    `/${BS}evil.com`,
    "//evil.com",
    "https://evil.com",
    `/${TAB}/evil.com`,
  ])(
    "ignores hostile next %j on a successful token-hash login",
    async (next) => {
      const res = await call(
        `token_hash=t&type=signup&next=${encodeURIComponent(next)}`,
      );
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/dashboard");
    },
  );

  it("still honours the same-origin paths the app's own email links use", async () => {
    for (const next of ["/update-password", "/setup?plan=pro", "/dashboard"]) {
      const res = await call(`code=abc&next=${encodeURIComponent(next)}`);
      expect(location(res).pathname + location(res).search).toBe(next);
    }
  });
});
