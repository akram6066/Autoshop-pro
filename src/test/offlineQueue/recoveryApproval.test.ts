/**
 * Owner-reviewed recovery, APPROVAL side (lib/sync/recoveryApproval.ts):
 *   * who may approve (server-verified owner only), and the explicit
 *     attribution confirmation;
 *   * what is created: a SEPARATE recovery entry under the ORIGINAL id, stamped
 *     with the approving owner, never the original staff member;
 *   * the original quarantined entry and its payload are preserved untouched;
 *   * only the four creator-scoped commands are recoverable;
 *   * dependencies are validated explicitly (not by created_at order);
 *   * duplicate approval, terminal conflict and re-approval rules;
 *   * the approval is ONE transaction.
 */
vi.mock(
  "@/lib/supabase/client",
  async () =>
    (await import("@/test/helpers/offlineQueueMocks")).supabaseClientModule,
);
vi.mock(
  "@/lib/monitoring/sentry",
  async () => (await import("@/test/helpers/offlineQueueMocks")).sentryModule,
);

import { describe, expect, it, vi } from "vitest";
import {
  A,
  B,
  CUSTOMER,
  PRODUCT,
  SHOP,
  SHOP2,
  authServerUser,
  db,
  entry,
  id,
  queueRow,
  seedQueue,
  session,
  setupOfflineQueueHarness,
} from "@/test/helpers/offlineQueueHarness";
import {
  PAYLOADS,
  STAFF,
  asOwner,
  held,
  movementPayload,
  paymentPayload,
  returnPayload,
  salePayload,
  serverData,
} from "@/test/helpers/recoveryFixtures";
import {
  RecoveryError,
  approveRecovery,
  reviewRecovery,
  type RecoveryConfirmation,
} from "@/lib/sync/recoveryApproval";
import { SyncNotAuthorizedError } from "@/lib/sync/ownership";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { recoveryLocalKey } from "@/lib/sync/recoveryProtocol";
import type { SyncCommand, SyncCommandType } from "@/types/app";

setupOfflineQueueHarness();

const OK: RecoveryConfirmation = { acknowledgedAttribution: true };
const rows = () => db.rows("sync_queue") as SyncCommand[];
const recoveryRows = () => rows().filter((r) => r.recovered_from);

/** The code of the RecoveryError an approval throws. */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RecoveryError) return e.code;
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
  return "no error";
}

// ─── what an approval creates ─────────────────────────────────────────────────

describe("approving a held operation", () => {
  it.each(Object.keys(PAYLOADS) as Array<keyof typeof PAYLOADS>)(
    "%s: creates a recovery entry under the ORIGINAL id, stamped with the approving owner",
    async (command) => {
      const payload = PAYLOADS[command]();
      // a return also needs its sale and sale line to exist on the server
      const ret = (
        payload as { return?: { sale_id: string; sale_item_id: string } }
      ).return;
      asOwner({
        products: [{ id: PRODUCT, shop_id: SHOP }],
        customers: [{ id: CUSTOMER, shop_id: SHOP }],
        sales: ret ? [{ id: ret.sale_id, shop_id: SHOP }] : [],
        sale_items: ret ? [{ id: ret.sale_item_id }] : [],
      });
      const original = held(command, payload);
      await seedQueue(original);

      const { recoveryEntryId } = await approveRecovery(SHOP, original.id, OK);

      expect(recoveryEntryId).toBe(recoveryLocalKey(original.id));
      const r = queueRow(recoveryEntryId)!;
      expect(r).toMatchObject({
        id: `recovery:${original.id}`,
        shop_id: SHOP,
        command,
        status: "pending",
        attempts: 0,
        error: null,
        created_at: original.created_at, // order preserved
        user_id: A, // the verified approver ...
        wire_id: original.id, // ... under the ORIGINAL operation id
        recovered_from: original.id,
        recovery_approved_by: A,
      });
      expect(r.payload).toEqual(original.payload); // verbatim
      expect(r.payload).not.toBe(original.payload); // a copy, never shared
    },
  );

  it("never attributes the work to the original staff member: the hint is recorded, never used as an owner", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);

    const r = queueRow(recoveryLocalKey(original.id))!;
    expect(r.user_id).toBe(A);
    expect(r.user_id).not.toBe(STAFF);
    expect(r.recovery_approved_by).toBe(A);
    expect(r.recovery_legacy_actor_id).toBe(STAFF); // audit information only
    // the staff id still inside the payload is preserved but is not an owner
    expect((r.payload.sale as { user_id: string }).user_id).toBe(STAFF);
  });

  it("the recovery entry carries NO quarantine marker (it must be sendable), not even an empty legacy_actor_id key", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);

    const r = queueRow(recoveryLocalKey(original.id))!;
    expect(isQuarantinedEntry(r)).toBe(false);
    for (const key of [
      "quarantine_reason",
      "quarantined_from",
      "legacy_actor_id",
    ]) {
      expect(Object.prototype.hasOwnProperty.call(r, key)).toBe(false);
    }
  });

  it("the ORIGINAL stays quarantined with its payload and markers untouched; only its recovery info is added", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    const snapshot = JSON.parse(JSON.stringify(original));
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);

    const after = queueRow(original.id)!;
    expect(isQuarantinedEntry(after)).toBe(true);
    const { recovery, ...rest } = after;
    expect(rest).toEqual(snapshot);
    expect(recovery).toMatchObject({
      state: "in_progress",
      entry_id: `recovery:${original.id}`,
      approved_by: A,
      approvals: 1,
    });
    expect(after.recovered_at).toBeUndefined();
  });

  it("creates exactly one new row: nothing else in the queue changes", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    const bystander = entry({ id: id(), user_id: A });
    await seedQueue(original, bystander);
    const bystanderBefore = JSON.stringify(queueRow(bystander.id));
    await approveRecovery(SHOP, original.id, OK);
    expect(rows()).toHaveLength(3);
    expect(JSON.stringify(queueRow(bystander.id))).toBe(bystanderBefore);
  });
});

// ─── who may approve ──────────────────────────────────────────────────────────

describe("authorization", () => {
  async function seeded() {
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    return original;
  }

  it("a staff member (verified server-side) cannot approve; nothing is created", async () => {
    session(A, "owner"); // the LOCAL role claims owner ...
    serverData({ role: "staff" }); // ... the server says staff
    const original = await seeded();
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(recoveryRows()).toHaveLength(0);
    expect(queueRow(original.id)!.recovery).toBeUndefined();
  });

  it("a non-member cannot approve", async () => {
    session(A, "owner");
    serverData({ role: null });
    const original = await seeded();
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(recoveryRows()).toHaveLength(0);
  });

  it("offline / unverifiable identity cannot approve (the Auth server must answer)", async () => {
    session(A, "owner");
    serverData({ role: "owner" });
    authServerUser(null); // getUser() fails: offline or invalid token
    const original = await seeded();
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
    expect(recoveryRows()).toHaveLength(0);
  });

  it("a forged local owner role does not help: the persisted store role is irrelevant", async () => {
    session(A, "staff");
    serverData({ role: "staff" });
    const { useAuthStore } = await import("@/stores/authStore");
    useAuthStore.setState({ role: "owner" });
    const original = await seeded();
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toBeInstanceOf(
      SyncNotAuthorizedError,
    );
  });

  it("an owner of ANOTHER shop cannot approve this shop's held entries", async () => {
    session(A, "owner");
    serverData({ role: null }); // no membership row for SHOP
    const original = await seeded();
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toMatch(
      /SyncNotAuthorizedError/,
    );
  });

  it("the attribution confirmation is mandatory: 'recorded under YOUR name'", async () => {
    asOwner();
    const original = await seeded();
    for (const bad of [
      { acknowledgedAttribution: false },
      {} as RecoveryConfirmation,
    ]) {
      expect(await refusal(approveRecovery(SHOP, original.id, bad))).toBe(
        "attribution_not_confirmed",
      );
    }
    expect(recoveryRows()).toHaveLength(0);
  });

  it("the verified approver must be the live session user (the entry is only ever sent by that session)", async () => {
    asOwner();
    session(B, "owner"); // live session is B ...
    serverData({
      role: "owner",
      tables: { products: [{ id: PRODUCT, shop_id: SHOP }] },
    });
    authServerUser(A); // ... but the Auth server verified A
    const original = await seeded();
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "approver_mismatch",
    );
    expect(recoveryRows()).toHaveLength(0);
  });
});

// ─── only the four creator-scoped commands ────────────────────────────────────

describe("only the four approved commands are recoverable", () => {
  it.each<SyncCommandType>([
    "RECORD_STOCK_MOVEMENT",
    "TRANSFER_STOCK",
    "MANAGE_PRODUCT",
    "MANAGE_CUSTOMER",
    "CREATE_VARIANTS",
    "TRANSFER_LOCATION",
    "LEGACY_INSERT",
    "LEGACY_UPDATE",
    "LEGACY_DELETE",
  ])("%s is refused and nothing is created", async (command) => {
    asOwner();
    const original = held(command, movementPayload());
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "not_recoverable",
    );
    expect(recoveryRows()).toHaveLength(0);
    expect(queueRow(original.id)!.recovery).toBeUndefined();
  });
});

describe("malformed or unsafe payloads are refused", () => {
  const cases: Array<[string, SyncCommandType, Record<string, unknown>]> = [
    [
      "a sale without an id",
      "RECORD_SALE",
      {
        sale: { shop_id: SHOP },
        items: [{ product_id: PRODUCT, quantity: 1 }],
      },
    ],
    ["a sale naming a different shop", "RECORD_SALE", salePayload(SHOP2)],
    ["a sale without items", "RECORD_SALE", { ...salePayload(), items: [] }],
    [
      "a sale item with an invalid product id",
      "RECORD_SALE",
      { ...salePayload(), items: [{ product_id: "nope", quantity: 1 }] },
    ],
    [
      "a payment of zero",
      "RECORD_CUSTOMER_PAYMENT",
      { payment: { ...paymentPayload().payment, amount: 0 } },
    ],
    [
      "a payment without an id",
      "RECORD_CUSTOMER_PAYMENT",
      { payment: { shop_id: SHOP, customer_id: CUSTOMER, amount: 5 } },
    ],
    [
      "a movement without an id (replay could not be recognised)",
      "RECORD_INVENTORY_MOVEMENT",
      { movement: { shop_id: SHOP, product_id: PRODUCT, quantity: 1 } },
    ],
    [
      "a movement of quantity 0",
      "RECORD_INVENTORY_MOVEMENT",
      { movement: { ...movementPayload().movement, quantity: 0 } },
    ],
    [
      "a return without an id",
      "PROCESS_CUSTOMER_RETURN",
      {
        return: {
          shop_id: SHOP,
          sale_id: id(),
          sale_item_id: id(),
          product_id: PRODUCT,
          quantity: 1,
        },
      },
    ],
    [
      "a return naming a different shop",
      "PROCESS_CUSTOMER_RETURN",
      returnPayload(id(), id(), SHOP2),
    ],
    ["an empty payload", "RECORD_SALE", {}],
  ];

  it.each(cases)("%s", async (_label, command, payload) => {
    asOwner();
    const original = held(command, payload);
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "not_recoverable",
    );
    expect(recoveryRows()).toHaveLength(0);
  });

  it("an entry whose own id is not a uuid is refused (no valid operation id to preserve)", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload(), { id: "not-a-uuid" });
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "not_recoverable",
    );
  });
});

describe("only genuinely held entries of this shop can be approved", () => {
  it.each([["an unknown id", () => id(), "not_found"]])(
    "%s",
    async (_l, make, code) => {
      asOwner();
      expect(await refusal(approveRecovery(SHOP, make(), OK))).toBe(code);
    },
  );

  it("an entry of another shop is 'not found' for this shop", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload(SHOP2), {
      shop_id: SHOP2,
    });
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "not_found",
    );
  });

  it("a normal pending entry is not a held entry", async () => {
    asOwner();
    const normal = entry({
      id: id(),
      user_id: A,
      command: "RECORD_SALE",
      payload: salePayload(),
    });
    await seedQueue(normal);
    expect(await refusal(approveRecovery(SHOP, normal.id, OK))).toBe(
      "not_held",
    );
  });

  it("a recovery entry cannot be approved again as if it were held", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);
    expect(
      await refusal(approveRecovery(SHOP, recoveryLocalKey(original.id), OK)),
    ).toBe("not_held");
  });
});

// ─── duplicate approval and state gates ───────────────────────────────────────

describe("duplicate approval", () => {
  it("approving twice: the second is refused and still exactly one recovery entry exists", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    await approveRecovery(SHOP, original.id, OK);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "already_in_progress",
    );
    expect(recoveryRows()).toHaveLength(1);
  });

  it("two approvals started at the same time (double click, two tabs) create exactly one recovery entry", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    const results = await Promise.allSettled([
      approveRecovery(SHOP, original.id, OK),
      approveRecovery(SHOP, original.id, OK),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(recoveryRows()).toHaveLength(1);
    expect(queueRow(original.id)!.recovery!.approvals).toBe(1);
  });
});

describe("recovery states decide what an owner may do next", () => {
  async function withState(
    state: "conflict" | "blocked" | "retryable" | "completed" | "in_progress",
    withFailedRecovery = true,
  ) {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    original.recovery = {
      state,
      entry_id: recoveryLocalKey(original.id),
      approved_by: A,
      approved_at: "2026-11-13T09:00:00.000Z",
      approvals: 1,
      error: "previous failure",
    };
    if (state === "completed")
      original.recovered_at = "2026-11-13T09:05:00.000Z";
    await seedQueue(original);
    if (withFailedRecovery) {
      await seedQueue(
        entry({
          id: recoveryLocalKey(original.id),
          command: "RECORD_SALE",
          payload: original.payload,
          user_id: A,
          wire_id: original.id,
          recovered_from: original.id,
          recovery_approved_by: A,
          status: state === "in_progress" ? "pending" : "failed",
          error: "previous failure",
          attempts: 1,
        }),
      );
    }
    return original;
  }

  it("a creator-scoped CONFLICT is terminal: no re-approval, even with every confirmation", async () => {
    const original = await withState("conflict");
    for (const c of [OK, { ...OK, causeFixed: true }]) {
      expect(await refusal(approveRecovery(SHOP, original.id, c))).toBe(
        "terminal_conflict",
      );
    }
    expect(queueRow(original.id)!.recovery!.state).toBe("conflict");
    expect(queueRow(recoveryLocalKey(original.id))!.status).toBe("failed");
  });

  it("a completed recovery cannot be approved again", async () => {
    const original = await withState("completed", false);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "already_completed",
    );
  });

  it("an in-progress recovery cannot be approved again", async () => {
    const original = await withState("in_progress");
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "already_in_progress",
    );
  });

  it("a BLOCKED (permanent failure) recovery needs explicit confirmation that the cause is fixed", async () => {
    const original = await withState("blocked");
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "confirmation_required",
    );
    expect(
      await refusal(
        approveRecovery(SHOP, original.id, { ...OK, causeFixed: false }),
      ),
    ).toBe("confirmation_required");
    expect(queueRow(original.id)!.recovery!.state).toBe("blocked"); // untouched
  });

  it("... and with that confirmation it is approved again under the SAME id (never a new one)", async () => {
    const original = await withState("blocked");
    await approveRecovery(SHOP, original.id, { ...OK, causeFixed: true });
    const r = queueRow(recoveryLocalKey(original.id))!;
    expect(r).toMatchObject({
      status: "pending",
      attempts: 0,
      error: null,
      wire_id: original.id,
      user_id: A,
    });
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "in_progress",
      approvals: 2,
    });
    expect(recoveryRows()).toHaveLength(1);
  });

  it("a RETRYABLE recovery (retries used up) can be approved again without the cause-fixed confirmation", async () => {
    const original = await withState("retryable");
    await approveRecovery(SHOP, original.id, OK);
    expect(queueRow(original.id)!.recovery).toMatchObject({
      state: "in_progress",
      approvals: 2,
    });
  });

  it("a live (pending / synced) recovery entry is never replaced", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    await seedQueue(
      entry({
        id: recoveryLocalKey(original.id),
        command: "RECORD_SALE",
        payload: original.payload,
        user_id: A,
        wire_id: original.id,
        recovered_from: original.id,
        status: "pending",
      }),
    );
    // original has no recovery state (e.g. tampered): the live entry still wins
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "already_in_progress",
    );
    expect(queueRow(recoveryLocalKey(original.id))!.status).toBe("pending");
  });
});

// ─── dependencies ─────────────────────────────────────────────────────────────

describe("dependencies are validated explicitly (not by created_at order)", () => {
  const productInsert = (productId: string, over: Partial<SyncCommand> = {}) =>
    entry({
      id: id(),
      command: "MANAGE_PRODUCT",
      payload: { op: "INSERT", product: { id: productId, shop_id: SHOP } },
      user_id: A,
      ...over,
    });
  const saleOf = (productId: string) => {
    const p = salePayload();
    p.items[0].product_id = productId;
    return p;
  };

  it("a sale of a product that a still-PENDING (older) queue entry creates is refused", async () => {
    const newProduct = id();
    asOwner({ customers: [{ id: CUSTOMER, shop_id: SHOP }] });
    const provider = productInsert(newProduct, {
      created_at: "2026-11-12T07:00:00.000Z", // OLDER than the sale
    });
    const original = held("RECORD_SALE", saleOf(newProduct), {
      created_at: "2026-11-12T08:00:00.000Z",
    });
    await seedQueue(provider, original);

    let err: RecoveryError | undefined;
    try {
      await approveRecovery(SHOP, original.id, OK);
    } catch (e) {
      err = e as RecoveryError;
    }
    expect(err).toBeInstanceOf(RecoveryError);
    expect(err!.code).toBe("dependency");
    expect(err!.review!.unmetQueue).toEqual([
      {
        kind: "products",
        id: newProduct,
        waitingOn: {
          entryId: provider.id,
          command: "MANAGE_PRODUCT",
          status: "pending",
        },
      },
    ]);
    expect(recoveryRows()).toHaveLength(0);
  });

  it("a NEWER provider blocks just the same: order is not the test, being applied is", async () => {
    const newProduct = id();
    asOwner({});
    const provider = productInsert(newProduct, {
      created_at: "2026-11-12T09:00:00.000Z", // NEWER than the sale
    });
    const original = held("RECORD_SALE", saleOf(newProduct), {
      created_at: "2026-11-12T08:00:00.000Z",
    });
    await seedQueue(provider, original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "dependency",
    );
  });

  it.each(["failed", "quarantined"] as const)(
    "a provider that is %s does not satisfy the dependency",
    async (status) => {
      const newProduct = id();
      asOwner({});
      const provider = productInsert(newProduct, {
        status,
        ...(status === "quarantined"
          ? {
              user_id: null,
              quarantine_reason: "legacy_owner_unknown" as const,
            }
          : {}),
      });
      const original = held("RECORD_SALE", saleOf(newProduct));
      await seedQueue(provider, original);
      expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
        "dependency",
      );
    },
  );

  it("once the provider is SYNCED the dependency is met and the approval goes through", async () => {
    const newProduct = id();
    asOwner({ products: [{ id: newProduct, shop_id: SHOP }] });
    const provider = productInsert(newProduct, { status: "synced" });
    const original = held("RECORD_SALE", saleOf(newProduct));
    await seedQueue(provider, original);
    await approveRecovery(SHOP, original.id, OK);
    expect(recoveryRows()).toHaveLength(1);
  });

  it("a return depends on its sale: refused while the sale is still held, allowed once that sale was RECOVERED", async () => {
    asOwner({ products: [{ id: PRODUCT, shop_id: SHOP }] });
    const sale = held("RECORD_SALE", salePayload());
    const s = sale.payload.sale as { id: string };
    const itemId = (sale.payload.items as Array<{ id: string }>)[0].id;
    const ret = held("PROCESS_CUSTOMER_RETURN", returnPayload(s.id, itemId));
    await seedQueue(sale, ret);

    expect(await refusal(approveRecovery(SHOP, ret.id, OK))).toBe("dependency");

    // the sale is approved, but until it is ACCEPTED the return still waits
    await approveRecovery(SHOP, sale.id, OK);
    expect(await refusal(approveRecovery(SHOP, ret.id, OK))).toBe("dependency");

    // the server accepts the sale's recovery: the original is marked recovered
    await db.sync_queue.update(sale.id, {
      recovered_at: "2026-11-13T10:00:00.000Z",
      recovery: { ...queueRow(sale.id)!.recovery!, state: "completed" },
    });
    await db.sync_queue.update(recoveryLocalKey(sale.id), { status: "synced" });
    await approveRecovery(SHOP, ret.id, OK);
    expect(queueRow(recoveryLocalKey(ret.id))).toBeTruthy();
  });

  it("a variant created by a pending CREATE_VARIANTS entry is a dependency of a sale line", async () => {
    const variantId = id();
    asOwner({});
    const provider = entry({
      id: id(),
      command: "CREATE_VARIANTS",
      payload: {
        productId: PRODUCT,
        variants: [{ id: variantId, product_id: PRODUCT }],
      },
      user_id: A,
    });
    const p = salePayload();
    (p.items[0] as Record<string, unknown>).variant_id = variantId;
    const original = held("RECORD_SALE", p);
    await seedQueue(provider, original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "dependency",
    );
  });

  it("another shop's queue entries never count as providers", async () => {
    const newProduct = id();
    asOwner({ products: [{ id: newProduct, shop_id: SHOP }] });
    const other = productInsert(newProduct, { shop_id: SHOP2 });
    const original = held("RECORD_SALE", saleOf(newProduct));
    await seedQueue(other, original);
    await approveRecovery(SHOP, original.id, OK); // nothing blocks it
  });
});

describe("rows no queue entry creates must exist on the server", () => {
  it("a product missing on the server blocks the approval (and the owner is told which)", async () => {
    asOwner({ customers: [{ id: CUSTOMER, shop_id: SHOP }] }); // no products
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    let err: RecoveryError | undefined;
    try {
      await approveRecovery(SHOP, original.id, OK);
    } catch (e) {
      err = e as RecoveryError;
    }
    expect(err!.code).toBe("dependency");
    expect(err!.review!.missingRemote).toEqual([
      { kind: "products", id: PRODUCT },
    ]);
    expect(recoveryRows()).toHaveLength(0);
  });

  it("the existence read is scoped to THIS shop: a product of another shop does not count", async () => {
    const f = asOwner({
      products: [{ id: PRODUCT, shop_id: SHOP2 }], // exists, but in another shop
    });
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "dependency",
    );
    const productRead = f.readLog.find((l) => l.table === "products")!;
    expect(productRead.filters).toContainEqual(["shop_id", SHOP]);
  });

  it("a server that cannot be asked (offline) refuses the approval: nothing is assumed", async () => {
    session(A, "owner");
    serverData({
      role: "owner",
      tables: { products: [{ id: PRODUCT, shop_id: SHOP }], customers: [] },
      failTables: ["products"],
    });
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "verification_failed",
    );
    expect(recoveryRows()).toHaveLength(0);
  });

  it("a payment's customer, a movement's product and a return's rows are all checked", async () => {
    asOwner({}); // nothing exists on the server
    for (const [command, payload] of [
      ["RECORD_CUSTOMER_PAYMENT", paymentPayload()],
      ["RECORD_INVENTORY_MOVEMENT", movementPayload()],
      ["PROCESS_CUSTOMER_RETURN", returnPayload()],
    ] as const) {
      const original = held(command, payload);
      await seedQueue(original);
      expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
        "dependency",
      );
    }
    expect(recoveryRows()).toHaveLength(0);
  });

  it("reviewRecovery reports the same findings without creating anything", async () => {
    asOwner({});
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    const review = await reviewRecovery(SHOP, original);
    expect(review).toMatchObject({
      recoverable: true,
      remoteChecked: true,
      unmetQueue: [],
    });
    expect(review.missingRemote.length).toBeGreaterThan(0);
    expect(recoveryRows()).toHaveLength(0);
  });
});

// ─── the approval is one transaction ──────────────────────────────────────────

describe("the approval is a single transaction", () => {
  it("if writing the recovery entry fails, the original is left exactly as it was", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    const before = JSON.stringify(queueRow(original.id));

    const put = vi
      .spyOn(db.sync_queue, "put")
      .mockRejectedValueOnce(new Error("disk full"));
    await expect(approveRecovery(SHOP, original.id, OK)).rejects.toThrow(
      "disk full",
    );
    put.mockRestore();

    expect(JSON.stringify(queueRow(original.id))).toBe(before);
    expect(recoveryRows()).toHaveLength(0);
  });

  it("if the original is updated after the preflight (made ineligible), the transaction refuses and writes nothing", async () => {
    asOwner();
    const original = held("RECORD_SALE", salePayload());
    await seedQueue(original);
    // simulate another tab recovering it between the preflight and the write
    const realGet = db.sync_queue.get.bind(db.sync_queue);
    let calls = 0;
    vi.spyOn(db.sync_queue, "get").mockImplementation(async (key: string) => {
      const row = await realGet(key);
      if (key === original.id && ++calls >= 2 && row) {
        return {
          ...row,
          recovery: {
            state: "in_progress",
            entry_id: "x",
            approved_by: B,
            approved_at: "t",
            approvals: 1,
          },
        };
      }
      return row;
    });
    expect(await refusal(approveRecovery(SHOP, original.id, OK))).toBe(
      "already_in_progress",
    );
    vi.restoreAllMocks();
    expect(recoveryRows()).toHaveLength(0);
  });
});
