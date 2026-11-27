/**
 * BE-16 review finding: the URL parser NORMALISES the path, so a payload that
 * passes every check on the RAW string can still come out as a
 * protocol-relative "//evil.com" and send the browser off-site:
 *
 *   "/.//evil.com"      -> "//evil.com"
 *   "/a/..//evil.com"   -> "//evil.com"
 *   "/%2e//evil.com"    -> "//evil.com"
 *
 * safeNextPath now re-validates its normalised result. Every payload below must
 * resolve on the request origin, and the route must never redirect off it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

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
import { safeNextPath } from "@/lib/auth/callback";

const ORIGIN = "https://app.example.com";

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key-123";
});

// Built with String.fromCharCode so the test source holds no literal backslash
// or control characters to be mis-read.
const BS = String.fromCharCode(92);
const TAB = String.fromCharCode(9);
const NL = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const NUL = String.fromCharCode(0);

/** The payloads from the review. */
const REVIEW_PAYLOADS: Array<[string, string]> = [
  ["dot then double slash", "/.//evil.com"],
  ["parent segment then double slash", "/a/..//evil.com"],
  ["encoded dot, double slash", "/%2e//evil.com"],
  ["double dot, double slash", "/..//evil.com"],
  ["encoded double dot (upper case), double slash", "/%2E%2E//evil.com"],
  ["mixed dot segments, double slash", "/x/./..//evil.com"],
];

/** Further variants: dot-segments, backslashes, controls, encodings, schemes. */
const MORE_PAYLOADS: Array<[string, string]> = [
  // dot-segment families
  ["encoded double dot lower case", "/%2e%2e//evil.com"],
  ["encoded single dot upper case", "/%2E//evil.com"],
  ["dot dot dot slash", "/././/evil.com"],
  ["parent, current, double slash", "/a/.././/evil.com"],
  ["two parents", "/a/b/../..//evil.com"],
  ["leading parents", "/../..//evil.com"],
  ["encoded parents in sequence", "/%2e%2e/%2e%2e//evil.com"],
  ["encoded dots after a segment", "/a/%2e%2e//evil.com"],
  ["encoded dots (upper) after a segment", "/a/%2E%2E//evil.com"],
  ["two encoded single dots", "/%2e/%2e//evil.com"],
  ["with query", "/.//evil.com?x=1"],
  ["with fragment", "/.//evil.com#frag"],
  ["with a path and query", "/..//evil.com/path?next=/dashboard"],
  ["long chain of parents", "/" + "a/..//".repeat(6) + "evil.com"],
  ["encoded dot then encoded slash", "/%2e/%2f/evil.com"],
  ["dot then encoded slash", "/.%2f/evil.com"],
  // backslash mixes
  ["dot then backslash", `/.${BS}evil.com`],
  ["double dot then backslash", `/..${BS}evil.com`],
  ["dot, backslash, slash", `/.${BS}/evil.com`],
  ["parent then backslash", `/a/..${BS}evil.com`],
  ["dot, double slash, backslash", `/.//${BS}evil.com`],
  ["backslash after slash", `/${BS}evil.com`],
  ["two backslashes", `/${BS}${BS}evil.com`],
  ["backslash slash", `/${BS}/evil.com`],
  ["dot, two backslashes", `/.${BS}${BS}evil.com`],
  ["only backslashes", `${BS}${BS}evil.com`],
  // slashes
  ["triple slash", "///evil.com"],
  ["quadruple slash", "////evil.com"],
  ["encoded slash", "/%2f/evil.com"],
  ["encoded slash (upper case)", "/%2F/evil.com"],
  ["two encoded slashes", "/%2f%2fevil.com"],
  ["encoded backslash", "/%5cevil.com"],
  ["encoded backslash (upper case)", "/%5Cevil.com"],
  // double / odd encodings
  ["double-encoded slash", "/%252f/evil.com"],
  ["double-encoded backslash", "/%255cevil.com"],
  ["double-encoded dots", "/%252e%252e//evil.com"],
  ["double-encoded double slash", "/%252F%252Fevil.com"],
  ["malformed percent escape", "/%E0%A4%A//evil.com"],
  ["encoded NUL", "/%00/evil.com"],
  // raw and encoded control characters
  ["raw tab between slashes", `/${TAB}/evil.com`],
  ["raw newline between slashes", `/${NL}/evil.com`],
  ["raw carriage return between slashes", `/${CR}/evil.com`],
  ["dot then raw tab", `/.${TAB}/evil.com`],
  ["two raw tabs", `/${TAB}${TAB}evil.com`],
  ["parent then raw newline", `/..${NL}/evil.com`],
  ["raw NUL", `/dashboard${NUL}`],
  ["encoded tab", "/%09/evil.com"],
  ["encoded newline", "/%0a/evil.com"],
  ["encoded carriage return", "/%0d/evil.com"],
  ["encoded CRLF", "/%0A%0D/evil.com"],
  ["dot then encoded tab", "/.%09/evil.com"],
  // absolute and scheme URLs
  ["https URL", "https://evil.com"],
  ["http URL", "http://evil.com"],
  ["upper-case scheme", "HTTPS://EVIL.COM"],
  ["ftp URL", "ftp://evil.com"],
  ["protocol-relative", "//evil.com"],
  ["javascript scheme", "javascript:alert(1)"],
  ["mixed-case javascript scheme", "JaVaScRiPt:alert(1)"],
  ["data URL", "data:text/html,x"],
  ["vbscript scheme", "vbscript:x"],
  ["file URL", "file:///etc/passwd"],
  ["scheme without slashes", "https:evil.com"],
  ["scheme with one slash", "https:/evil.com"],
  ["mailto", "mailto:a@b.c"],
  // other shapes that must stay on this origin
  ["userinfo-looking path", "/@evil.com"],
  ["encoded at sign", "/%40evil.com"],
  ["host in the query", "/?next=//evil.com"],
  ["host in the fragment", "/#//evil.com"],
  ["semicolon then slashes", "/;//evil.com"],
  ["encoded parent and slash", "/%2e%2e%2f%2fevil.com"],
  ["full-width solidus", "/／/evil.com"],
  ["division slash", "/∕/evil.com"],
  ["fraction slash", "/⁄/evil.com"],
  ["line separator", "/ /evil.com"],
  // degenerate input
  ["empty", ""],
  ["space", " "],
  ["leading space", " /dashboard"],
  ["no leading slash", "dashboard"],
  ["single dot", "."],
  ["double dot", ".."],
  ["query only", "?x=1"],
  ["fragment only", "#x"],
];

const ALL_PAYLOADS = [...REVIEW_PAYLOADS, ...MORE_PAYLOADS];

describe("safeNextPath: the normalised result stays on the origin", () => {
  it("covers the six review payloads and at least 40 further variants", () => {
    expect(REVIEW_PAYLOADS).toHaveLength(6);
    expect(MORE_PAYLOADS.length).toBeGreaterThanOrEqual(40);
  });

  it.each(ALL_PAYLOADS)(
    "%s: %j resolves on the request origin",
    (_label, payload) => {
      const out = safeNextPath(payload, ORIGIN, "/dashboard");
      expect(new URL(out, ORIGIN).origin).toBe(ORIGIN);
      // and is never a protocol-relative or backslash path, whatever the parser does
      expect(out.startsWith("//")).toBe(false);
      expect(out.includes(BS)).toBe(false);
    },
  );

  it.each(REVIEW_PAYLOADS)(
    "%s: %j is refused (falls back)",
    (_label, payload) => {
      expect(safeNextPath(payload, ORIGIN, "/dashboard")).toBe("/dashboard");
      expect(safeNextPath(payload, ORIGIN, "/setup")).toBe("/setup");
    },
  );

  it("null and undefined fall back", () => {
    expect(
      new URL(safeNextPath(null, ORIGIN, "/dashboard"), ORIGIN).origin,
    ).toBe(ORIGIN);
    expect(
      new URL(safeNextPath(undefined, ORIGIN, "/dashboard"), ORIGIN).origin,
    ).toBe(ORIGIN);
  });

  it("legitimate paths are returned as before", () => {
    expect(safeNextPath("/dashboard", ORIGIN)).toBe("/dashboard");
    expect(safeNextPath("/setup?plan=pro&interval=annual", ORIGIN)).toBe(
      "/setup?plan=pro&interval=annual",
    );
    expect(safeNextPath("/update-password", ORIGIN)).toBe("/update-password");
    expect(safeNextPath("/choose-plan", ORIGIN)).toBe("/choose-plan");
    // a harmless parent segment is still resolved, exactly as before the fix
    expect(safeNextPath("/a/b/../c", ORIGIN)).toBe("/a/c");
  });
});

describe("GET /api/auth/callback with a dot-segment next", () => {
  const call = (qs: string) =>
    GET(new NextRequest(`${ORIGIN}/api/auth/callback?${qs}`));
  const location = (res: Response) =>
    new URL(res.headers.get("location") as string);

  it.each(REVIEW_PAYLOADS)(
    "%s: %j never redirects off-origin",
    async (_label, payload) => {
      for (const qs of [
        `code=abc&next=${encodeURIComponent(payload)}`,
        `token_hash=t&type=signup&next=${encodeURIComponent(payload)}`,
      ]) {
        const res = await call(qs);
        expect(res.status).toBe(307);
        expect(location(res).origin).toBe(ORIGIN);
        expect(location(res).pathname).toBe("/dashboard");
      }
    },
  );
});
