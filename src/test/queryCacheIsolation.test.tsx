/**
 * React Query cache isolation across authentication changes (lib/query/client.ts, components/
 * providers.tsx). The REAL Providers, the REAL hooks (useSubscription, useInvites, useProducts)
 * and the REAL auth-event wiring; only the network, Supabase and IndexedDB are stand-ins.
 *
 *   1. owner signs out, staff signs in, same tab: nothing of the owner is readable;
 *   2. a different user signs in without a sign-out (another tab): same;
 *   3. switching shops never shows the previous shop's list;
 *   4. a request that completes after sign-out cannot populate the new session's cache;
 *   5. late mutation continuations (optimistic writes, rollbacks) cannot write into the new
 *      session's cache, and the mutation itself still completes (its offline write is not lost);
 *   6. persisted state under a different user: there is no persisted query cache, and the
 *      persisted auth store of another account is detected and discarded;
 *   7. normal sign-in / sign-out / refresh / same-user re-authentication.
 * The sync queue and IndexedDB rows are covered by otherUsersUnsyncedRows.test.ts.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const OWNER = "aaaaaaaa-0000-4000-8000-00000000000a";
const STAFF = "bbbbbbbb-0000-4000-8000-00000000000b";
const SHOP_A = "11111111-1111-4111-8111-111111111111";
const SHOP_B = "22222222-2222-4222-8222-222222222222";

const h = vi.hoisted(() => ({
  authCb: null as null | ((event: string, session: unknown) => void),
  unsubscribe: vi.fn(),
  email: "owner@t.test",
  invites: vi.fn(),
  products: vi.fn(),
  subscription: vi.fn(),
  pathname: "/dashboard" as string | null,
}));

vi.mock("next/navigation", () => ({ usePathname: () => h.pathname }));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => {
    const builder: Record<string, unknown> = {};
    builder.select = () => builder;
    builder.eq = () => builder;
    builder.then = (
      ok: (v: unknown) => unknown,
      ko?: (e: unknown) => unknown,
    ) => Promise.resolve(h.invites()).then(ok, ko);
    return {
      auth: {
        onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
          h.authCb = cb;
          return { data: { subscription: { unsubscribe: h.unsubscribe } } };
        },
        getUser: async () => ({ data: { user: { email: h.email } } }),
      },
      from: () => builder,
      rpc: vi.fn(),
    };
  },
}));
vi.mock("@/lib/supabase/fetchAllProducts", () => ({
  fetchAllProducts: (_s: unknown, shopId: string) => h.products(shopId),
}));
vi.mock("@/lib/db/instance", () => ({
  getDb: () => ({}),
  getLocalInventoryLevels: vi.fn(async () => []),
  getLocalProducts: vi.fn(async () => []),
  levelRowKey: vi.fn(),
  seedProducts: async (_shopId: string, products: unknown[]) => products,
  pruneOldData: vi.fn(async () => undefined),
}));
const enqueue = vi.fn();
vi.mock("@/lib/sync/queue", () => ({
  enqueue: (...a: unknown[]) => enqueue(...a),
  notifyQueueChanged: vi.fn(),
  flushQueue: vi.fn(async () => undefined),
  flushOtherOwnQueues: vi.fn(async () => undefined),
}));

import { Providers } from "@/components/providers";
import { useSubscription } from "@/hooks/useSubscription";
import { useInvites } from "@/hooks/useTeam";
import { useProducts, productKeys } from "@/hooks/useProducts";
import { useAuthStore, isForeignPersistedSession } from "@/stores/authStore";
import {
  decideAuthTransition,
  adoptPendingQueryClient,
  getCurrentQueryClient,
  getQueryClientGeneration,
  getQueryClientSnapshot,
  handleAuthIdentityEvent,
  resetQueryClientForTests,
} from "@/lib/query/client";

type Seen = { sub: string; invites: string; products: string };
let seen: Seen[] = [];

function Probe({ shopId }: { shopId: string | null }) {
  const { sub } = useSubscription();
  const invites = useInvites();
  const products = useProducts(shopId);
  seen.push({
    sub: JSON.stringify(sub),
    invites: JSON.stringify(invites.data ?? null),
    products: JSON.stringify(products.data ?? null),
  });
  return <div data-testid="probe" />;
}

const session = (id: string) => ({ user: { id } });
const fire = (event: string, id: string | null) =>
  act(async () => {
    h.authCb!(event, id ? session(id) : null);
  });

/** What each account's server would answer. */
function serveAs(who: "owner" | "staff") {
  const tag = who === "owner" ? "OWNER" : "STAFF";
  h.email = `${who}@t.test`;
  h.subscription.mockImplementation(() => ({ plan: `${tag}-PLAN` }));
  h.invites.mockImplementation(() => ({
    data: [{ id: `${tag}-INVITE` }],
    error: null,
  }));
  h.products.mockImplementation(async (shopId: string) => [
    {
      id: `${tag}-${shopId.slice(0, 2)}`,
      name: `${tag}-product`,
      is_archived: false,
      shop_id: shopId,
    },
  ]);
}

const mentions = (rows: Seen[], needle: string) =>
  rows.some(
    (r) =>
      r.sub.includes(needle) ||
      r.invites.includes(needle) ||
      r.products.includes(needle),
  );

beforeEach(() => {
  resetQueryClientForTests();
  h.authCb = null;
  h.pathname = "/dashboard";
  seen = [];
  vi.clearAllMocks();
  localStorage.clear();
  useAuthStore.getState().reset();
  global.fetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => h.subscription(),
  })) as never;
  serveAs("owner");
});
afterEach(() => {
  vi.useRealTimers();
});

/** The sign-out redirect: the old page unmounts and the route changes to /login. */
function leaveToLogin(view: ReturnType<typeof render>) {
  view.rerender(<Providers>{null}</Providers>);
  h.pathname = "/login";
  view.rerender(<Providers>{null}</Providers>);
}

async function mountAs(userId: string, shopId: string | null = SHOP_A) {
  useAuthStore.setState({ userId });
  const utils = render(
    <Providers>
      <Probe shopId={shopId} />
    </Providers>,
  );
  await waitFor(() => expect(h.authCb).not.toBeNull());
  await fire("INITIAL_SESSION", userId);
  return utils;
}

describe("decideAuthTransition (pure)", () => {
  const cases: Array<
    [
      string,
      string | null | undefined,
      string,
      string | null | undefined,
      string,
      string | null | undefined,
    ]
  > = [
    [
      "first event, user known",
      undefined,
      "INITIAL_SESSION",
      OWNER,
      "none",
      OWNER,
    ],
    [
      "first event, no session",
      undefined,
      "INITIAL_SESSION",
      null,
      "none",
      null,
    ],
    [
      "sign-out of a signed-in user",
      OWNER,
      "SIGNED_OUT",
      null,
      "replace",
      null,
    ],
    ["a second SIGNED_OUT", null, "SIGNED_OUT", null, "none", null],
    [
      "sign-in after a sign-out (cache already replaced)",
      null,
      "SIGNED_IN",
      STAFF,
      "none",
      STAFF,
    ],
    ["repeated SIGNED_IN, same user", OWNER, "SIGNED_IN", OWNER, "none", OWNER],
    [
      "TOKEN_REFRESHED, same user",
      OWNER,
      "TOKEN_REFRESHED",
      OWNER,
      "none",
      OWNER,
    ],
    ["USER_UPDATED, same user", OWNER, "USER_UPDATED", OWNER, "none", OWNER],
    [
      "a DIFFERENT user without a sign-out",
      OWNER,
      "SIGNED_IN",
      STAFF,
      "replace-and-remount",
      STAFF,
    ],
    [
      "a different user on TOKEN_REFRESHED",
      OWNER,
      "TOKEN_REFRESHED",
      STAFF,
      "replace-and-remount",
      STAFF,
    ],
    [
      "an event with no user changes nothing",
      OWNER,
      "INITIAL_SESSION",
      null,
      "none",
      OWNER,
    ],
  ];
  it.each(cases)("%s", (_label, prev, event, user, transition, next) => {
    expect(decideAuthTransition(prev, event, user)).toEqual({
      transition,
      next,
    });
  });
});

describe("1. owner signs out, staff signs in, same tab", () => {
  it("staff never see an owner entry: not in the cache, not on screen, and every query is fetched fresh", async () => {
    const view = await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    await waitFor(() => expect(seen.at(-1)!.invites).toContain("OWNER-INVITE"));
    await waitFor(() =>
      expect(seen.at(-1)!.products).toContain("OWNER-product"),
    );
    const ownerClient = getCurrentQueryClient();
    const fetchesBefore = vi.mocked(global.fetch).mock.calls.length;

    // sign out: the page navigates away (Probe unmounts), then staff sign in on the same tab
    await fire("SIGNED_OUT", null);
    leaveToLogin(view);
    expect(getCurrentQueryClient()).not.toBe(ownerClient);
    expect(getCurrentQueryClient().getQueryCache().getAll()).toHaveLength(0);
    expect(ownerClient.getQueryCache().getAll()).toHaveLength(0); // dropped once the old pages are gone

    serveAs("staff");
    useAuthStore.setState({ userId: STAFF });
    await fire("SIGNED_IN", STAFF);
    seen = [];
    h.pathname = "/pos";
    view.rerender(
      <Providers>
        <Probe shopId={SHOP_A} />
      </Providers>,
    );
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("STAFF-PLAN"));
    await waitFor(() => expect(seen.at(-1)!.invites).toContain("STAFF-INVITE"));
    await waitFor(() =>
      expect(seen.at(-1)!.products).toContain("STAFF-product"),
    );

    expect(mentions(seen, "OWNER")).toBe(false); // not in ANY render, not even a first frame
    expect(vi.mocked(global.fetch).mock.calls.length).toBeGreaterThan(
      fetchesBefore,
    ); // refetched, not served
  });

  it("the query keys of the identity-dependent data carry the user", async () => {
    await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    const keys = getCurrentQueryClient()
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(keys).toContainEqual(["subscription", OWNER]);
    expect(keys).toContainEqual(["shop-invites", OWNER]);
  });
});

describe("2. a different user signs in while the tab stays open (no sign-out in this tab)", () => {
  it("the cache is replaced and the mounted page is rebuilt on the new client: no owner data at any time afterwards", async () => {
    await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    const before = getQueryClientGeneration();

    serveAs("staff");
    useAuthStore.setState({ userId: STAFF });
    seen = [];
    await fire("SIGNED_IN", STAFF); // another tab signed in as someone else
    await waitFor(() => expect(seen.at(-1)?.sub ?? "").toContain("STAFF-PLAN"));
    await waitFor(() =>
      expect(seen.at(-1)!.products).toContain("STAFF-product"),
    );

    expect(getQueryClientGeneration()).toBe(before + 1);
    expect(mentions(seen, "OWNER")).toBe(false);
  });
});

describe("3. shop switching", () => {
  it("while the other shop loads, the previous shop's products are never shown", async () => {
    const view = await mountAs(OWNER, SHOP_A);
    await waitFor(() => expect(seen.at(-1)!.products).toContain("OWNER-11"));

    let release!: (v: unknown[]) => void;
    h.products.mockImplementation((shopId: string) =>
      shopId === SHOP_B
        ? new Promise((r) => {
            release = r;
          })
        : Promise.resolve([]),
    );
    seen = [];
    view.rerender(
      <Providers>
        <Probe shopId={SHOP_B} />
      </Providers>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    // B is still loading: whatever is shown, it is not shop A's list
    expect(seen.every((r) => !r.products.includes("OWNER-11"))).toBe(true);

    await act(async () => {
      release([
        { id: "B1", name: "B-product", is_archived: false, shop_id: SHOP_B },
      ]);
    });
    await waitFor(() => expect(seen.at(-1)!.products).toContain("B-product"));
    expect(seen.every((r) => !r.products.includes("OWNER-11"))).toBe(true);
  });

  it("the same shop keeps its previous list while it refetches (no flash of an empty list)", async () => {
    await mountAs(OWNER, SHOP_A);
    await waitFor(() => expect(seen.at(-1)!.products).toContain("OWNER-11"));
    seen = [];
    await act(async () => {
      await getCurrentQueryClient().invalidateQueries({
        queryKey: productKeys.all(SHOP_A),
      });
    });
    expect(seen.every((r) => r.products.includes("OWNER-11"))).toBe(true);
  });
});

describe("4. a request that completes after sign-out", () => {
  it("cannot populate the new session's cache; the new session fetches its own data", async () => {
    let finishOwner!: (v: unknown) => void;
    h.subscription.mockImplementation(
      () =>
        new Promise((r) => {
          finishOwner = r;
        }),
    );
    const view = await mountAs(OWNER);
    await waitFor(() => expect(vi.mocked(global.fetch)).toHaveBeenCalled());
    const ownerClient = getCurrentQueryClient();

    await fire("SIGNED_OUT", null); // the owner's request is still in flight
    leaveToLogin(view);
    serveAs("staff");
    useAuthStore.setState({ userId: STAFF });
    await fire("SIGNED_IN", STAFF);

    await act(async () => {
      finishOwner({ plan: "OWNER-PLAN-LATE" }); // the owner's answer arrives now
      await Promise.resolve();
    });
    const everything = JSON.stringify(
      getCurrentQueryClient()
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    );
    expect(everything).not.toContain("OWNER-PLAN-LATE");
    expect(
      JSON.stringify(
        ownerClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain("OWNER-PLAN-LATE");

    seen = [];
    h.pathname = "/pos";
    view.rerender(
      <Providers>
        <Probe shopId={SHOP_A} />
      </Providers>,
    );
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("STAFF-PLAN"));
    expect(seen.some((r) => r.sub.includes("OWNER-PLAN-LATE"))).toBe(false);
  });
});

describe("5. late mutation continuations after sign-out", () => {
  function Seller({ onDone }: { onDone: (run: () => Promise<void>) => void }) {
    const qc = useQueryClient(); // captured by the mutation's closure, like every hook in the app
    const m = useMutation({
      mutationFn: async (gate: Promise<void>) => {
        await gate; // the offline write path: Dexie transaction + enqueue happen here
        await enqueue("RECORD_SALE", { sale: "owner-sale" });
        qc.setQueryData(productKeys.all(SHOP_A), [
          { id: "OPTIMISTIC-OWNER", name: "owner-optimistic" },
        ]);
      },
      onSuccess: () => {
        qc.setQueryData(["subscription", OWNER], { plan: "OWNER-STALE-WRITE" });
        void qc.invalidateQueries({ queryKey: ["shop-invites"] });
      },
    });
    onDone(() => m.mutateAsync(gateRef.promise));
    return null;
  }
  const gateRef = { promise: Promise.resolve() as Promise<void> };

  it("the mutation still completes (its offline write is kept) but its cache writes land on the old client only", async () => {
    let release!: () => void;
    gateRef.promise = new Promise<void>((r) => {
      release = r;
    });
    let start!: () => Promise<void>;
    const view = render(
      <Providers>
        <Seller onDone={(run) => (start = run)} />
      </Providers>,
    );
    await waitFor(() => expect(h.authCb).not.toBeNull());
    await fire("INITIAL_SESSION", OWNER);
    const ownerClient = getCurrentQueryClient();

    let finished!: Promise<void>;
    act(() => {
      finished = start(); // the owner presses "sell"; the work is in flight
    });

    await fire("SIGNED_OUT", null);
    view.rerender(<Providers>{null}</Providers>);
    await fire("SIGNED_IN", STAFF);
    const staffClient = getCurrentQueryClient();
    expect(staffClient).not.toBe(ownerClient);

    await act(async () => {
      release();
      await finished;
    });

    // the legitimate offline operation was NOT lost by the account change
    expect(enqueue).toHaveBeenCalledWith("RECORD_SALE", { sale: "owner-sale" });
    // ...and none of its cache writes reached the staff session
    expect(staffClient.getQueryData(productKeys.all(SHOP_A))).toBeUndefined();
    expect(staffClient.getQueryData(["subscription", OWNER])).toBeUndefined();
    expect(staffClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("a stale write on a captured client is isolated: it lands on the old client, never the current one", () => {
    handleAuthIdentityEvent("INITIAL_SESSION", OWNER);
    const captured = getCurrentQueryClient();
    handleAuthIdentityEvent("SIGNED_OUT", null);
    handleAuthIdentityEvent("SIGNED_IN", STAFF);
    captured.setQueryData(productKeys.all(SHOP_A), ["owner-optimistic"]); // a rollback / optimistic write
    expect(
      getCurrentQueryClient().getQueryData(productKeys.all(SHOP_A)),
    ).toBeUndefined();
  });
});

describe("sign-out: React keeps the old client until the old pages are gone", () => {
  it("the provider keeps handing the old client to the still-mounted pages; code outside React already has the new one", async () => {
    const view = await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    const ownerClient = getCurrentQueryClient();

    await fire("SIGNED_OUT", null);
    expect(getCurrentQueryClient()).not.toBe(ownerClient); // switchShop, the sync interval, ...
    expect(getQueryClientSnapshot().client).toBe(ownerClient); // the mounted pages' context

    h.pathname = "/login"; // the route changed: the old pages are gone
    view.rerender(<Providers>{null}</Providers>);
    expect(getQueryClientSnapshot().client).toBe(getCurrentQueryClient());
  });

  it("safety net: without any route change the current client is adopted after the fallback delay", async () => {
    vi.useFakeTimers();
    handleAuthIdentityEvent("INITIAL_SESSION", OWNER);
    const ownerClient = getQueryClientSnapshot().client;
    handleAuthIdentityEvent("SIGNED_OUT", null);
    expect(getQueryClientSnapshot().client).toBe(ownerClient);
    vi.advanceTimersByTime(5001);
    expect(getQueryClientSnapshot().client).toBe(getCurrentQueryClient());
    expect(ownerClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("a user signing in hands over the current client at once, without remounting", () => {
    handleAuthIdentityEvent("INITIAL_SESSION", OWNER);
    handleAuthIdentityEvent("SIGNED_OUT", null);
    const key = getQueryClientSnapshot().remountKey;
    expect(adoptPendingQueryClient()).toBe(true);
    handleAuthIdentityEvent("SIGNED_IN", STAFF);
    expect(getQueryClientSnapshot().remountKey).toBe(key);
    expect(getQueryClientSnapshot().client).toBe(getCurrentQueryClient());
  });
});

describe("6. persisted state under a different user", () => {
  it("there is no persisted React Query cache to restore (no persister dependency, no persisted query keys)", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(__dirname, "../../package.json"), "utf8"),
    );
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(
      deps.filter((d) =>
        /persist-client|query-persist|query-sync-storage|query-async-storage/.test(
          d,
        ),
      ),
    ).toEqual([]);
  });

  it("the persisted auth store of ANOTHER account is recognised so it can be discarded", () => {
    expect(isForeignPersistedSession(OWNER, STAFF)).toBe(true);
    expect(isForeignPersistedSession(OWNER, OWNER)).toBe(false);
    expect(isForeignPersistedSession(null, STAFF)).toBe(false); // nothing persisted
    expect(isForeignPersistedSession(OWNER, null)).toBe(false); // offline cold start: not verifiable
    expect(isForeignPersistedSession(undefined, undefined)).toBe(false);
  });

  it("rehydrating the owner's persisted store, then verifying a staff user: reset + clearStorage leaves nothing of the owner", () => {
    localStorage.setItem(
      "autoshop-auth",
      JSON.stringify({
        state: {
          shop: { id: SHOP_A, name: "Owner shop" },
          shops: [],
          role: "owner",
          shopId: SHOP_A,
          userId: OWNER,
          platformAdminUserId: null,
        },
        version: 0,
      }),
    );
    useAuthStore.persist.rehydrate();
    const persistedUserId = useAuthStore.getState().userId; // what init() captures right after rehydrate
    expect(persistedUserId).toBe(OWNER);
    expect(useAuthStore.getState().role).toBe("owner");

    // init(): getUser() verified STAFF
    if (isForeignPersistedSession(persistedUserId, STAFF)) {
      useAuthStore.getState().reset();
      useAuthStore.persist.clearStorage();
    }
    expect(useAuthStore.getState()).toMatchObject({
      role: null,
      shopId: null,
      userId: null,
      shop: null,
    });
    expect(localStorage.getItem("autoshop-auth")).toBeNull();
  });
});

describe("7. normal sign-in, sign-out and account switching", () => {
  it("TOKEN_REFRESHED and a repeated SIGNED_IN for the same user keep the cache (no needless reset)", async () => {
    await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    const client = getCurrentQueryClient();
    const generation = getQueryClientGeneration();
    const entries = client.getQueryCache().getAll().length;

    await fire("TOKEN_REFRESHED", OWNER);
    await fire("SIGNED_IN", OWNER);
    await fire("USER_UPDATED", OWNER);

    expect(getCurrentQueryClient()).toBe(client);
    expect(getQueryClientGeneration()).toBe(generation);
    expect(client.getQueryCache().getAll()).toHaveLength(entries);
  });

  it("the same user signing out and back in starts from an empty cache and refetches", async () => {
    const view = await mountAs(OWNER);
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    await fire("SIGNED_OUT", null);
    leaveToLogin(view);
    expect(getCurrentQueryClient().getQueryCache().getAll()).toHaveLength(0);
    const calls = vi.mocked(global.fetch).mock.calls.length;

    await fire("SIGNED_IN", OWNER);
    useAuthStore.setState({ userId: OWNER });
    h.pathname = "/dashboard";
    view.rerender(
      <Providers>
        <Probe shopId={SHOP_A} />
      </Providers>,
    );
    await waitFor(() => expect(seen.at(-1)!.sub).toContain("OWNER-PLAN"));
    expect(vi.mocked(global.fetch).mock.calls.length).toBeGreaterThan(calls);
  });

  it("signing in from a signed-out tab does not rebuild the page (the login form must be able to finish)", async () => {
    await mountAs(OWNER);
    await fire("SIGNED_OUT", null);
    const generation = getQueryClientGeneration();
    await fire("SIGNED_IN", STAFF);
    expect(getQueryClientGeneration()).toBe(generation);
  });

  it("the auth listener is removed on unmount", async () => {
    const view = await mountAs(OWNER);
    view.unmount();
    expect(h.unsubscribe).toHaveBeenCalled();
  });
});
