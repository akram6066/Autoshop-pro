/**
 * Scheduled-job routes.
 *
 * Vercel Cron invokes the configured path with HTTP GET and sends
 * `Authorization: Bearer $CRON_SECRET` (verified against the Vercel docs,
 * "How cron jobs work" and "Securing cron jobs"). The routes used to export
 * only POST, so every Vercel invocation would have been answered 405. These
 * tests pin: every path in vercel.json exports GET (and POST for pg_net),
 * both methods are authorized identically, and the secret check is strict.
 */
import { readFileSync } from "fs";
import { resolve } from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const rpc = vi.fn();
const from = vi.fn();
vi.mock("@/lib/admin/db", () => ({ adminDb: () => ({ rpc, from }) }));
vi.mock("@/lib/admin/logger", () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
}));
const initiateStkPush = vi.fn();
vi.mock("@/lib/mpesa", () => ({
  initiateStkPush: (...a: unknown[]) => initiateStkPush(...a),
}));

// The reconcile job has its own suite (mpesaReconcile.test.ts); here only its route wiring matters.
vi.mock("@/lib/jobs/reconcileMpesa", () => ({
  runReconcileMpesa: vi
    .fn()
    .mockResolvedValue({ ok: true, data: { settled: 0 } }),
}));

import * as downgrade from "@/app/api/admin/run-downgrade/route";
import * as prune from "@/app/api/admin/run-prune/route";
import * as billing from "@/app/api/admin/trigger-trial-billing/route";
import * as reconcile from "@/app/api/admin/reconcile-mpesa/route";
import { resolveHostRedirect } from "@/lib/hosts";
import {
  authorizeCron,
  cronSecretProblem,
  CRON_SECRET_MIN_LENGTH,
} from "@/lib/api/cron-auth";

const SECRET = "s3cr3t-value-0123456789abcdef-Zq8Lm2Xv";
const ROUTES = {
  "/api/admin/run-downgrade": downgrade,
  "/api/admin/run-prune": prune,
  "/api/admin/trigger-trial-billing": billing,
  "/api/admin/reconcile-mpesa": reconcile,
} as const;

const req = (
  path: string,
  method: "GET" | "POST",
  headers: Record<string, string> = {},
) => new NextRequest(`https://app.example.com${path}`, { method, headers });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = SECRET;
  rpc.mockResolvedValue({ data: 0, error: null });
  // trigger-trial-billing: no subscriptions due
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "eq", "not", "is", "lt"]) {
    chain[m] = () => chain;
  }
  chain.then = (resolve: (v: unknown) => void) =>
    resolve({ data: [], error: null });
  from.mockReturnValue(chain);
});

describe("vercel.json and the route handlers agree", () => {
  const config = JSON.parse(
    readFileSync(resolve(__dirname, "../../vercel.json"), "utf8"),
  ) as { crons: Array<{ path: string; schedule: string }> };

  it("declares every scheduled route", () => {
    expect(config.crons.map((c) => c.path).sort()).toEqual(
      Object.keys(ROUTES).sort(),
    );
  });

  it.each(Object.entries(ROUTES))(
    "%s exports GET (Vercel Cron) and POST (pg_net / manual)",
    (_path, mod) => {
      expect(typeof mod.GET).toBe("function");
      expect(typeof mod.POST).toBe("function");
    },
  );

  it("every path Vercel will call with GET has a GET handler", () => {
    for (const { path } of config.crons) {
      const mod = ROUTES[path as keyof typeof ROUTES];
      expect(mod, `no handler module for ${path}`).toBeDefined();
      expect(typeof mod.GET).toBe("function");
    }
  });
});

describe.each(Object.entries(ROUTES))("%s", (path, mod) => {
  for (const method of ["GET", "POST"] as const) {
    const handler = mod[method];

    it(`${method}: runs for Vercel's bearer header`, async () => {
      const res = await handler(
        req(path, method, { authorization: `Bearer ${SECRET}` }),
      );
      expect(res.status).toBe(200);
    });

    it(`${method}: runs for the x-cron-secret header`, async () => {
      const res = await handler(req(path, method, { "x-cron-secret": SECRET }));
      expect(res.status).toBe(200);
    });

    it(`${method}: 401 with no credential, a wrong one, or a near-miss`, async () => {
      for (const headers of [
        {},
        { authorization: "Bearer wrong" },
        { authorization: `Bearer ${SECRET}x` },
        { authorization: `Bearer ${SECRET.slice(0, -1)}` },
        { "x-cron-secret": "" },
        { authorization: "Bearer " },
      ]) {
        const res = await handler(req(path, method, headers));
        expect(res.status).toBe(401);
      }
      expect(rpc).not.toHaveBeenCalled();
      expect(initiateStkPush).not.toHaveBeenCalled();
    });

    it(`${method}: 503 (not 401) when CRON_SECRET is not configured`, async () => {
      delete process.env.CRON_SECRET;
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const res = await handler(
        req(path, method, { authorization: "Bearer anything" }),
      );
      consoleError.mockRestore();
      expect(res.status).toBe(503);
      expect(rpc).not.toHaveBeenCalled();
    });
  }
});

describe("authorizeCron", () => {
  const r = (headers: Record<string, string>) =>
    new NextRequest("https://app.example.com/x", { headers });

  it("returns null only for the exact secret", () => {
    expect(
      authorizeCron(r({ authorization: `Bearer ${SECRET}` }), "t"),
    ).toBeNull();
    expect(
      authorizeCron(r({ authorization: "Bearer nope" }), "t")?.status,
    ).toBe(401);
  });

  it("does not throw on credentials of a different length (constant-time compare)", () => {
    expect(() =>
      authorizeCron(r({ authorization: `Bearer ${"x".repeat(5000)}` }), "t"),
    ).not.toThrow();
  });

  it("an empty configured secret is treated as not configured", () => {
    process.env.CRON_SECRET = "";
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    expect(authorizeCron(r({ authorization: "Bearer " }), "t")?.status).toBe(
      503,
    );
    consoleError.mockRestore();
  });
});

describe("the daily expiry job through GET (what Vercel actually calls)", () => {
  it("runs expire_stale_subscriptions exactly once", async () => {
    rpc.mockResolvedValue({ data: 3, error: null });
    const res = await downgrade.GET(
      req("/api/admin/run-downgrade", "GET", {
        authorization: `Bearer ${SECRET}`,
      }),
    );
    expect(await res.json()).toEqual({ ok: true, expired: 3 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("expire_stale_subscriptions");
  });
});

describe("CRON_SECRET strength (fail closed)", () => {
  const r = (headers: Record<string, string>) =>
    new NextRequest("https://app.example.com/x", { headers });

  it.each([
    ["too short", "a1B2c3D4e5F6g7H8"],
    ["the .env template placeholder", "generate-with-openssl-rand-hex-32"],
    ["change-me padded to length", "change-me-change-me-change-me-change-me"],
    ["a your-* placeholder", "your-cron-secret-0123456789abcdefghij"],
    ["one repeated character", "a".repeat(64)],
    ["few distinct characters", "ab".repeat(32)],
  ])("503s even for the matching credential: %s", (_name, weak) => {
    process.env.CRON_SECRET = weak;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const res = authorizeCron(r({ authorization: `Bearer ${weak}` }), "t");
    expect(res?.status).toBe(503);
    // The reason is logged, the secret itself never is.
    const logged = consoleError.mock.calls.flat().join(" ");
    expect(logged).toContain("CRON_SECRET rejected");
    expect(logged).not.toContain(weak);
    consoleError.mockRestore();
  });

  it("accepts a generated 64-char hex secret and the minimum-length boundary", () => {
    const hex =
      "0f8e4c7a91b2d3e5a6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d";
    expect(cronSecretProblem(hex)).toBeNull();
    const edge = "Zq8Lm2Xv9Kp4Rt7Wn3Yb6Hc1Dg5Fj0Ae".slice(
      0,
      CRON_SECRET_MIN_LENGTH,
    );
    expect(edge).toHaveLength(CRON_SECRET_MIN_LENGTH);
    expect(cronSecretProblem(edge)).toBeNull();
    expect(cronSecretProblem(edge.slice(0, -1))).toMatch(/shorter than/);
  });
});

describe("every cron route refuses a weak secret, on both methods, before any job runs", () => {
  it.each(
    Object.keys(ROUTES).flatMap((p) =>
      (["GET", "POST"] as const).map((m) => [p, m] as const),
    ),
  )("%s %s", async (path, method) => {
    process.env.CRON_SECRET = "change-me";
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const handler = ROUTES[path as keyof typeof ROUTES][method];
    const res = await handler(
      req(path, method, { authorization: "Bearer change-me" }),
    );
    expect(res.status).toBe(503);
    expect(rpc).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("the schedule and the request path", () => {
  const config = JSON.parse(
    readFileSync(resolve(__dirname, "../../vercel.json"), "utf8"),
  ) as { crons: Array<{ path: string; schedule: string }> };
  it("every schedule is a valid 5-field cron expression and no two jobs share a path", () => {
    const paths = config.crons.map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    for (const { schedule } of config.crons) {
      expect(schedule.trim().split(/\s+/)).toHaveLength(5);
    }
  });

  it("no host-routing rule can redirect a cron request (Vercel may call any of the project's hosts)", () => {
    for (const kind of ["marketing", "app", "superadmin", "other"] as const) {
      for (const { path } of config.crons) {
        expect(
          resolveHostRedirect({ kind, pathname: path, search: "" }),
        ).toBeNull();
      }
    }
  });
});
