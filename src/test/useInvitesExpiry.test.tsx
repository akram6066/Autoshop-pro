/**
 * useInvites after phase 5 (F2): expiry is enforced by the DATABASE (RLS policy
 * "users can view own invites" requires expires_at > now(), migration
 * 20261126133000, tested in tests/db/inviteVisibility.db.test.ts), so the hook must
 * keep sending its ORIGINAL query and must not use the device clock.
 *
 * MOCKED test: the Supabase query builder is a stub that records calls. It proves
 * what the hook asks for. It does NOT prove PostgREST accepts it or that the policy
 * filters rows; that is the DB suite (PGlite, no PostgREST). No real Supabase /
 * PostgREST integration test exists in this repository.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const calls: Array<[string, ...unknown[]]> = [];

function builder() {
  const b: Record<string, unknown> = {};
  for (const m of ["select", "eq", "or", "gt", "gte", "filter"]) {
    b[m] = (...args: unknown[]) => {
      calls.push([m, ...args]);
      return b;
    };
  }
  b.then = (resolve: (v: unknown) => void) =>
    resolve({ data: [{ id: "i1" }], error: null });
  return b;
}

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({
        data: { user: { email: "invitee@example.test" } },
      }),
    },
    from: (table: string) => {
      calls.push(["from", table]);
      return builder();
    },
  }),
}));

describe("useInvites (mocked query builder)", () => {
  it("sends the original query: pending invites for the signed-in e-mail, no client-side expiry filter", async () => {
    const { useInvites } = await import("@/hooks/useTeam");
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const Wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useInvites(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(calls).toEqual([
      ["from", "shop_invites"],
      ["select", "*, shop:shops(name)"],
      ["eq", "status", "pending"],
      ["eq", "email", "invitee@example.test"],
    ]);
    expect(result.current.data).toEqual([{ id: "i1" }]);
  });

  it("does not read the device clock to decide what to show", () => {
    const src = readFileSync(resolve(__dirname, "../hooks/useTeam.ts"), "utf8");
    const start = src.indexOf("export function useInvites()");
    const end = src.indexOf("export function useAcceptInvite()");
    const body = src.slice(start, end);
    expect(body).not.toMatch(/new Date\(|Date\.now\(|expires_at\.(gt|gte|lt)/);
  });
});
