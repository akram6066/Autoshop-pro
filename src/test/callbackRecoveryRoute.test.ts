/**
 * Route-level checks for /api/auth/callback with the REAL helpers (hotfix on top
 * of the recovery-flow hardening):
 *   1. a recovery request with a malicious `next` still ends on the
 *      update-password path on OUR origin, with the recovery marker set;
 *   2. a non-recovery request carrying a dot-segment payload ends on our origin;
 *   3. token_hash + type=signup still succeeds and lands on /setup.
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
import { RECOVERY_COOKIE } from "@/lib/auth/callback";

const ORIGIN = "https://app.example.com";
const USER = "00000000-0000-4000-8000-0000000000bb";
const call = (qs: string) =>
  GET(new NextRequest(`${ORIGIN}/api/auth/callback?${qs}`));
const location = (res: Response) => new URL(res.headers.get("location")!);
const q = (v: string) => encodeURIComponent(v);

const BS = String.fromCharCode(92);

const DOT_SEGMENTS = [
  "/.//evil.com",
  "/a/..//evil.com",
  "/%2e//evil.com",
  "/..//evil.com",
  "/%2E%2E//evil.com",
  "/x/./..//evil.com",
];

const MALICIOUS_NEXT = [
  ...DOT_SEGMENTS,
  "//evil.com",
  "https://evil.com/x",
  `/${BS}evil.com`,
  "javascript:alert(1)",
];

beforeEach(() => {
  vi.clearAllMocks();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://x.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
  exchangeCodeForSession.mockResolvedValue({
    data: { user: { id: USER }, session: {} },
    error: null,
  });
  verifyOtp.mockResolvedValue({
    data: { user: { id: USER }, session: {} },
    error: null,
  });
  setSession.mockResolvedValue({ data: { user: { id: USER } }, error: null });
});

describe("recovery request with a malicious next", () => {
  it.each(MALICIOUS_NEXT)(
    "token_hash type=recovery, next=%j: ends on /update-password on our origin, marker set",
    async (next) => {
      const res = await call(`token_hash=t&type=recovery&next=${q(next)}`);
      expect(res.status).toBe(307);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/update-password");
      expect(location(res).search).toBe("");
      expect(res.cookies.get(RECOVERY_COOKIE)?.value).toBe(USER);
      expect(verifyOtp).toHaveBeenCalledWith({
        type: "recovery",
        token_hash: "t",
      });
    },
  );

  it.each(MALICIOUS_NEXT)(
    "PKCE code whose exchange reports a recovery, next=%j: ends on /update-password on our origin",
    async (next) => {
      exchangeCodeForSession.mockResolvedValue({
        data: {
          user: { id: USER },
          session: {},
          redirectType: "recovery",
        },
        error: null,
      });
      const res = await call(`code=c&next=${q(next)}`);
      expect(res.status).toBe(307);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/update-password");
      expect(res.cookies.get(RECOVERY_COOKIE)?.value).toBe(USER);
    },
  );

  it("a failed recovery still goes to sign-in on our origin, with no marker", async () => {
    verifyOtp.mockResolvedValue({
      data: { user: null },
      error: { message: "expired" },
    });
    const res = await call(`token_hash=t&type=recovery&next=${q("/.//evil.com")}`);
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname).toBe("/login");
    expect(location(res).searchParams.get("reason")).toBe("reset_link_invalid");
    expect(res.cookies.get(RECOVERY_COOKIE)).toBeUndefined();
  });
});

describe("non-recovery request with dot-segment payloads", () => {
  it.each(DOT_SEGMENTS)(
    "code flow, next=%j: ends on our origin at /dashboard, no recovery marker",
    async (next) => {
      const res = await call(`code=c&next=${q(next)}`);
      expect(res.status).toBe(307);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/dashboard");
      expect(res.cookies.get(RECOVERY_COOKIE)).toBeUndefined();
    },
  );

  it.each(DOT_SEGMENTS)(
    "token_hash type=signup, next=%j: ends on our origin at /dashboard, no recovery marker",
    async (next) => {
      const res = await call(`token_hash=t&type=signup&next=${q(next)}`);
      expect(res.status).toBe(307);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/dashboard");
      expect(res.cookies.get(RECOVERY_COOKIE)).toBeUndefined();
    },
  );

  it.each(DOT_SEGMENTS)(
    "failed exchange, next=%j: the failure redirect is on our origin",
    async (next) => {
      exchangeCodeForSession.mockResolvedValue({
        data: { user: null },
        error: { message: "bad" },
      });
      const res = await call(`code=c&next=${q(next)}`);
      expect(location(res).origin).toBe(ORIGIN);
      expect(location(res).pathname).toBe("/login");
      expect(location(res).searchParams.get("reason")).toBe(
        "confirmation_failed",
      );
    },
  );
});

describe("token_hash + type=signup still works", () => {
  it("verifies the token and redirects to /setup with the plan query intact, no recovery marker", async () => {
    const res = await call(
      `token_hash=abc&type=signup&next=${q("/setup?plan=pro&interval=annual")}`,
    );
    expect(verifyOtp).toHaveBeenCalledTimes(1);
    expect(verifyOtp).toHaveBeenCalledWith({
      type: "signup",
      token_hash: "abc",
    });
    expect(res.status).toBe(307);
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname).toBe("/setup");
    expect(location(res).search).toBe("?plan=pro&interval=annual");
    expect(res.cookies.get(RECOVERY_COOKIE)).toBeUndefined();
  });

  it("plain /setup works too", async () => {
    const res = await call(`token_hash=abc&type=signup&next=${q("/setup")}`);
    expect(location(res).origin).toBe(ORIGIN);
    expect(location(res).pathname).toBe("/setup");
  });
});
