import { beforeEach, describe, expect, it, vi } from "vitest";

const insert = vi.fn();
const maybeSingle = vi.fn();

vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    from: (table: string) => ({
      insert: (row: unknown) => insert(table, row),
      select: () => ({ eq: () => ({ maybeSingle }) }),
    }),
  }),
}));

import {
  recordSubscriptionEvent,
  snapshotSubscription,
} from "@/lib/subscription/events";

const BEFORE = { id: "sub-1", status: "trial", plan_id: "plan-a" };

beforeEach(() => {
  insert.mockReset();
  maybeSingle.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("recordSubscriptionEvent", () => {
  it("maps the change onto a subscription_events row", async () => {
    insert.mockResolvedValue({ error: null });
    await recordSubscriptionEvent({
      userId: "u1",
      eventType: "admin_extended",
      before: BEFORE,
      toStatus: "active",
      toPlanId: "plan-b",
      actorType: "admin",
      actorId: "admin-1",
      metadata: { months: 3 },
    });
    expect(insert).toHaveBeenCalledWith("subscription_events", {
      account_ref: "u1",
      user_id: "u1",
      subscription_id: "sub-1",
      event_type: "admin_extended",
      from_status: "trial",
      to_status: "active",
      from_plan_id: "plan-a",
      to_plan_id: "plan-b",
      actor_type: "admin",
      actor_id: "admin-1",
      metadata: { months: 3 },
    });
  });

  it("keeps the plan when none is given and tolerates a missing 'before'", async () => {
    insert.mockResolvedValue({ error: null });
    await recordSubscriptionEvent({
      userId: "u1",
      eventType: "cancelled",
      before: null,
      toStatus: "cancelled",
      actorType: "user",
    });
    const row = insert.mock.calls[0][1] as Record<string, unknown>;
    expect(row).toMatchObject({
      subscription_id: null,
      from_status: null,
      from_plan_id: null,
      to_plan_id: null,
      actor_id: null,
      metadata: {},
    });
  });

  it("never throws when the insert returns an error", async () => {
    insert.mockResolvedValue({ error: { code: "23514" } });
    await expect(
      recordSubscriptionEvent({
        userId: "u1",
        eventType: "cancelled",
        before: BEFORE,
        toStatus: "cancelled",
        actorType: "user",
      }),
    ).resolves.toBeUndefined();
  });

  it("never throws when the database call itself throws", async () => {
    insert.mockRejectedValue(new Error("connection reset"));
    await expect(
      recordSubscriptionEvent({
        userId: "u1",
        eventType: "cancelled",
        before: BEFORE,
        toStatus: "cancelled",
        actorType: "user",
      }),
    ).resolves.toBeUndefined();
  });
});

describe("snapshotSubscription", () => {
  it("returns the current row, or null when there is none", async () => {
    maybeSingle.mockResolvedValueOnce({ data: BEFORE });
    expect(await snapshotSubscription("u1")).toEqual(BEFORE);
    maybeSingle.mockResolvedValueOnce({ data: null });
    expect(await snapshotSubscription("u2")).toBeNull();
  });
});
