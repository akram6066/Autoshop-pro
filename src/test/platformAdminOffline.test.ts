/**
 * A platform admin must not be silently treated as staff after an offline cold
 * start (profile is not persisted). The persisted hint is only what the client
 * SENDS; the database still decides (tests/db/manageProductPriceGate.db.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/monitoring/sentry", () => ({
  setSentryUser: vi.fn(),
  clearSentryUser: vi.fn(),
  captureException: vi.fn(),
}));

import { useAuthStore } from "@/stores/authStore";
import { canSetPricesIn } from "@/hooks/useCanSetPrices";

const SHOP = "11111111-1111-4111-8111-111111111111";
const shops = [
  {
    id: SHOP,
    name: "S",
    address: null,
    created_at: "",
    plan: "free",
    role: "staff",
  },
] as never;
const shop = { id: SHOP, name: "S" } as never;

function load(isAdmin: boolean | undefined) {
  useAuthStore
    .getState()
    .setAll(
      { id: "u1" } as never,
      { id: "u1", shop_id: SHOP, role: "staff", is_admin: isAdmin } as never,
      shop,
      shops,
    );
}

beforeEach(() => {
  localStorage.clear();
  useAuthStore.getState().reset();
});

describe("platform admin flag survives an offline cold start", () => {
  it("is persisted next to the other session hints, from the server-loaded profile", () => {
    load(true);
    const saved = JSON.parse(localStorage.getItem("autoshop-auth")!).state;
    expect(saved.platformAdminUserId).toBe("u1");
    expect(saved).not.toHaveProperty("profile");
  });

  it("offline cold start (profile gone, hint rehydrated): an admin keeps price rights in a shop where they are staff", async () => {
    load(true);
    // New page load, no network: only persisted state comes back.
    useAuthStore.setState({ profile: null, user: null });
    await useAuthStore.persist.rehydrate();
    expect(useAuthStore.getState().profile).toBeNull();
    expect(canSetPricesIn(SHOP)).toBe(true);
  });

  it("a normal staff member never gets price rights from the hint", async () => {
    load(false);
    useAuthStore.setState({ profile: null, user: null });
    await useAuthStore.persist.rehydrate();
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("the live server profile always wins over a stale hint (admin revoked)", () => {
    load(true);
    expect(canSetPricesIn(SHOP)).toBe(true);
    load(false); // next online load: profile says not admin
    expect(useAuthStore.getState().platformAdminUserId).toBeNull();
    expect(canSetPricesIn(SHOP)).toBe(false);
    // even if the hint were stale, a loaded profile decides
    useAuthStore.setState({ platformAdminUserId: "u1" });
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("sign-out (reset) clears the hint", () => {
    load(true);
    useAuthStore.getState().reset();
    expect(useAuthStore.getState().platformAdminUserId).toBeNull();
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("a missing is_admin (older profile rows) is not an admin", () => {
    load(undefined);
    expect(useAuthStore.getState().platformAdminUserId).toBeNull();
  });

  it("sign-out clears the persisted hint from storage, not only from memory", () => {
    load(true);
    useAuthStore.getState().reset();
    useAuthStore.persist.clearStorage();
    expect(localStorage.getItem("autoshop-auth")).toBeNull();
  });
});

describe("account switching never inherits another user's hint", () => {
  it("a different verified user on the device gets no rights from the previous admin's hint", async () => {
    load(true); // user u1 is an admin
    useAuthStore.setState({ profile: null, user: null });
    await useAuthStore.persist.rehydrate();
    expect(canSetPricesIn(SHOP)).toBe(true);
    // Another account is verified on this device (e.g. login completed, profile not yet loaded / offline).
    useAuthStore.getState().setVerifiedUserId("u2");
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("the new account's own profile load replaces the hint (admin -> normal staff user)", () => {
    load(true);
    useAuthStore
      .getState()
      .setAll(
        { id: "u2" } as never,
        { id: "u2", shop_id: SHOP, role: "staff", is_admin: false } as never,
        shop,
        shops,
      );
    expect(useAuthStore.getState().platformAdminUserId).toBeNull();
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("setProfile (e.g. an account edit) keeps the hint in step with the profile", () => {
    load(true);
    useAuthStore
      .getState()
      .setProfile({
        id: "u1",
        shop_id: SHOP,
        role: "staff",
        is_admin: false,
      } as never);
    expect(useAuthStore.getState().platformAdminUserId).toBeNull();
  });
});

describe("demoted while offline: the server stays authoritative", () => {
  it("the offline client still sends a price (stale hint), the reconnect refresh drops the rights", () => {
    load(true);
    useAuthStore.setState({ profile: null, user: null });
    expect(canSetPricesIn(SHOP)).toBe(true); // what the offline client believes
    // Back online: the profile read says the user is no longer an admin.
    load(false);
    expect(canSetPricesIn(SHOP)).toBe(false);
  });

  it("a price queued under the stale hint is NOT applied: the sync handler gets the database's refusal and replays without it", async () => {
    const { handlerFor } = await import("@/app/api/sync/_lib/commandHandlers");
    const rpc = vi.fn();
    rpc.mockResolvedValueOnce({
      data: null,
      error: { code: "42501", message: "Only owners can set prices" },
    });
    rpc.mockResolvedValueOnce({ data: "id", error: null });
    const product = { id: "p1", shop_id: SHOP, name: "Tyre", price: 1500 };
    const out = await handlerFor("MANAGE_PRODUCT")!({
      p: { op: "INSERT", product },
      commandId: "c1",
      supabase: { rpc } as never,
      call: (t) => Promise.resolve(t),
    });
    expect(out).toBeNull();
    expect(rpc.mock.calls[1][1].p_product).toMatchObject({ price: 0 }); // never 1500
  });
});
