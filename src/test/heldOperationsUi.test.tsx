/**
 * The owner-facing "Held operations" screen: the pure rules (which actions a
 * recovery state allows), the two modals, and the actions hook.
 *
 * The UI only SHOWS what is possible. Every action is re-authorized in
 * lib/sync (server-verified owner) and by /api/sync; those are tested in
 * offlineQueue/recovery*.test.ts and syncRecoveryRoute.test.ts. Not covered
 * here: the SyncBadge entry point and a real browser (no Playwright run).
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
vi.mock("@/components/ui/Modal", () => ({
  Modal: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title: string;
    children: ReactNode;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const queue = vi.hoisted(() => ({
  approveRecovery: vi.fn(),
  dismissFailedRecovery: vi.fn(),
  exportQuarantinedEntries: vi.fn(),
  notifyQueueChanged: vi.fn(),
}));
vi.mock("@/lib/sync/queue", async (orig) => ({
  ...(await orig<typeof import("@/lib/sync/queue")>()),
  ...queue,
}));

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { HeldOperationsModal } from "@/components/shop/sync/HeldOperationsModal";
import { RecoveryReviewModal } from "@/components/shop/sync/RecoveryReviewModal";
import { DismissAttemptModal } from "@/components/shop/sync/DismissAttemptModal";
import {
  recoveryErrorMessage,
  useRecoveryActions,
} from "@/components/shop/sync/useRecoveryActions";
import {
  buildHeldOperations,
  heldStateOf,
  summarizeOperation,
  type HeldOperation,
} from "@/lib/sync/recoverySummary";
import { RecoveryError, SyncNotAuthorizedError } from "@/lib/sync/queue";
import type { RecoveryReview } from "@/lib/sync/queue";
import type { RecoveryInfo, RecoveryState, SyncCommand } from "@/types/app";
import {
  PAYLOADS,
  STAFF,
  held,
  salePayload,
} from "@/test/helpers/recoveryFixtures";
import { A, SHOP, entry, id } from "@/test/helpers/offlineQueueHarness";

const info = (state: RecoveryState, error?: string): RecoveryInfo => ({
  state,
  entry_id: "recovery:x",
  approved_by: A,
  approved_at: "2026-11-13T09:00:00.000Z",
  approvals: 1,
  ...(error ? { error } : {}),
});

/** A held sale in the given recovery state. */
function op(
  state: RecoveryState | "held",
  over: Partial<SyncCommand> = {},
  recoveryStatus: SyncCommand["status"] | null = null,
): HeldOperation {
  const e = held("RECORD_SALE", salePayload(), over);
  if (state !== "held") e.recovery = info(state, over.recovery?.error);
  const recoveryEntry =
    recoveryStatus === null
      ? new Map()
      : new Map([
          [
            "recovery:x",
            entry({
              id: "recovery:x",
              recovered_from: e.id,
              status: recoveryStatus,
            }),
          ],
        ]);
  return buildHeldOperations([e], recoveryEntry)[0];
}

// ─── the rules ────────────────────────────────────────────────────────────────

describe("buildHeldOperations", () => {
  it("lists only genuinely held entries, oldest first: not recovery entries, not recovered ones, not ordinary ones", () => {
    const first = held("RECORD_SALE", salePayload(), {
      created_at: "2026-11-12T07:00:00.000Z",
    });
    const second = held(
      "RECORD_CUSTOMER_PAYMENT",
      PAYLOADS.RECORD_CUSTOMER_PAYMENT(),
      {
        created_at: "2026-11-12T09:00:00.000Z",
      },
    );
    const done = held("RECORD_SALE", salePayload(), {
      recovered_at: "2026-11-13T00:00:00.000Z",
    });
    const recoveryRow = entry({
      id: "recovery:y",
      recovered_from: id(),
      status: "pending",
    });
    const normal = entry({ id: id(), user_id: A });
    const list = buildHeldOperations(
      [second, done, recoveryRow, normal, first],
      new Map(),
    );
    expect(list.map((o) => o.entry.id)).toEqual([first.id, second.id]);
  });

  it.each([
    ["held", true, false, false],
    ["blocked", true, false, false],
    ["retryable", true, false, false],
    ["in_progress", false, false, false],
    ["conflict", false, false, true],
  ] as const)("state %s: canApprove=%s", (state, canApprove, _x, terminal) => {
    const o = op(state);
    expect(o.state).toBe(state === "held" ? "held" : state);
    expect(o.canApprove).toBe(canApprove);
    expect(o.terminal).toBe(terminal);
  });

  it("a conflict is terminal: no approval, ever", () => {
    const o = op("conflict", {}, "failed");
    expect(o.terminal).toBe(true);
    expect(o.canApprove).toBe(false);
    expect(o.canDismiss).toBe(true); // only the failed attempt may be removed
  });

  it("only the four commands are recoverable; others are export-only with a reason", () => {
    const stock = held(
      "RECORD_STOCK_MOVEMENT",
      PAYLOADS.RECORD_INVENTORY_MOVEMENT(),
    );
    const transfer = held("TRANSFER_STOCK", {});
    const product = held("MANAGE_PRODUCT", { op: "INSERT", product: {} });
    for (const e of [stock, transfer, product]) {
      const [o] = buildHeldOperations([e], new Map());
      expect(o.recoverable).toBe(false);
      expect(o.canApprove).toBe(false);
      expect(o.whyNot).toBeTruthy();
    }
  });

  it("a malformed operation of a recoverable kind is not recoverable", () => {
    const [o] = buildHeldOperations([held("RECORD_SALE", {})], new Map());
    expect(o.recoverable).toBe(false);
    expect(o.canApprove).toBe(false);
  });

  it("a failed attempt can be removed only in blocked / retryable / conflict", () => {
    expect(op("blocked", {}, "failed").canDismiss).toBe(true);
    expect(op("retryable", {}, "failed").canDismiss).toBe(true);
    expect(op("in_progress", {}, "pending").canDismiss).toBe(false);
    expect(op("blocked", {}, "pending").canDismiss).toBe(false);
    expect(op("held").canDismiss).toBe(false);
  });

  it("heldStateOf defaults to 'held'", () => {
    expect(heldStateOf({})).toBe("held");
  });
});

describe("summarizeOperation", () => {
  it("describes each of the four operations without any id", () => {
    const texts = [
      summarizeOperation({
        command: "RECORD_SALE",
        payload: { sale: { total_amount: 12500 }, items: [{}, {}, {}] },
      }),
      summarizeOperation({
        command: "RECORD_CUSTOMER_PAYMENT",
        payload: { payment: { amount: 40 } },
      }),
      summarizeOperation({
        command: "RECORD_INVENTORY_MOVEMENT",
        payload: { movement: { movement_type: "ADJUSTMENT_IN", quantity: 3 } },
      }),
      summarizeOperation({
        command: "PROCESS_CUSTOMER_RETURN",
        payload: { return: { quantity: 1 } },
      }),
    ];
    expect(texts[0]).toMatch(/Sale of 3 items, total/);
    expect(texts[1]).toMatch(/Customer payment of 40/);
    expect(texts[2]).toBe("Stock movement (adjustment in), quantity 3");
    expect(texts[3]).toBe("Customer return of 1 unit");
    for (const t of texts) expect(t).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("copes with missing or odd data", () => {
    expect(summarizeOperation({ command: "RECORD_SALE", payload: {} })).toBe(
      "Sale of 0 items",
    );
    expect(summarizeOperation({ command: "MANAGE_PRODUCT", payload: {} })).toBe(
      "Operation",
    );
  });
});

// ─── the list ─────────────────────────────────────────────────────────────────

describe("HeldOperationsModal", () => {
  const renderList = (
    items: HeldOperation[],
    extra: Partial<Parameters<typeof HeldOperationsModal>[0]> = {},
  ) => {
    const props = {
      items,
      busyKey: null,
      onReview: vi.fn(),
      onDismiss: vi.fn(),
      onExport: vi.fn(),
      onClose: vi.fn(),
      ...extra,
    };
    render(<HeldOperationsModal {...props} />);
    return props;
  };

  it("offers 'Review & recover' only where an approval is allowed", () => {
    const props = renderList([op("held")]);
    fireEvent.click(screen.getByRole("button", { name: "Review & recover" }));
    expect(props.onReview).toHaveBeenCalledTimes(1);
  });

  it("a conflict shows the terminal message and NO approve, retry or review button", () => {
    renderList([op("conflict", { recovery: info("conflict", "x") }, "failed")]);
    expect(screen.getByRole("alert").textContent).toMatch(/stopped for good/i);
    expect(screen.queryByRole("button", { name: /review/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Remove failed attempt" }),
    ).toBeTruthy();
  });

  it("a refused (blocked) recovery shows the reason and 'Review again'", () => {
    renderList([
      op(
        "blocked",
        { recovery: info("blocked", "Not enough stock for this sale") },
        "failed",
      ),
    ]);
    expect(screen.getByText(/Not enough stock for this sale/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
  });

  it("an interrupted (retryable) recovery shows why and offers 'Review again'", () => {
    renderList([
      op(
        "retryable",
        { recovery: info("retryable", "Unknown server error") },
        "failed",
      ),
    ]);
    expect(screen.getByRole("alert").textContent).toMatch(
      /Interrupted after repeated errors: Unknown server error/,
    );
    expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
  });

  it("an in-progress recovery shows the last message from its attempt", () => {
    const o = op("in_progress", {}, "pending");
    o.recoveryEntry = {
      ...(o.recoveryEntry as SyncCommand),
      error: "Waiting for network connection",
    };
    renderList([o]);
    expect(
      screen.getByText(/Last message: Waiting for network connection/),
    ).toBeTruthy();
  });

  it("an in-progress recovery waits: no action, and it says the original stays held", () => {
    renderList([op("in_progress", {}, "pending")]);
    expect(screen.queryByRole("button", { name: /review/i })).toBeNull();
    expect(screen.getByText(/original stays held/i)).toBeTruthy();
  });

  it("an unrecoverable kind is export-only", () => {
    renderList(buildHeldOperations([held("TRANSFER_STOCK", {})], new Map()));
    expect(screen.queryByRole("button", { name: /review/i })).toBeNull();
    expect(screen.getByText(/Cannot be recovered in the app/)).toBeTruthy();
  });

  it("disables every action while one is running", () => {
    renderList([op("held")], { busyKey: "x" });
    expect(
      (
        screen.getByRole("button", {
          name: "Review & recover",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "Export all as JSON",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("export and close are wired; an empty list says so", () => {
    const props = renderList([]);
    expect(screen.getByText("No held operations.")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    expect(props.onClose).toHaveBeenCalled();
  });
});

// ─── the review ───────────────────────────────────────────────────────────────

describe("RecoveryReviewModal", () => {
  const ready = (over: Partial<RecoveryReview> = {}): RecoveryReview => ({
    recoverable: true,
    unmetQueue: [],
    missingRemote: [],
    remoteChecked: true,
    ...over,
  });

  async function open(
    operation: HeldOperation,
    review: RecoveryReview = ready(),
  ) {
    const onApprove = vi.fn().mockResolvedValue({ ok: true });
    const onClose = vi.fn();
    render(
      <RecoveryReviewModal
        operation={operation}
        busy={false}
        loadReview={() => Promise.resolve(review)}
        onApprove={onApprove}
        onClose={onClose}
      />,
    );
    await screen.findByRole("button", { name: "Approve recovery" });
    return { onApprove, onClose };
  }
  const approveBtn = () =>
    screen.getByRole("button", {
      name: "Approve recovery",
    }) as HTMLButtonElement;
  const tick = (label: RegExp) => fireEvent.click(screen.getByLabelText(label));

  it("says who it was recorded by (unverified) and that it will be recorded under the owner's name", async () => {
    await open(op("held"));
    expect(screen.getByText(new RegExp(STAFF.slice(0, 8)))).toBeTruthy();
    expect(screen.getByText(/not verified/)).toBeTruthy();
    expect(screen.getByText(/your name/)).toBeTruthy();
    expect(
      screen.getByText(/original staff member is not credited/i),
    ).toBeTruthy();
  });

  it("approval stays disabled until the attribution is explicitly confirmed, then sends exactly that", async () => {
    const { onApprove, onClose } = await open(op("held"));
    expect(approveBtn().disabled).toBe(true);
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(false);
    fireEvent.click(approveBtn());
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));
    expect(onApprove).toHaveBeenCalledWith({ acknowledgedAttribution: true });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("after a refused attempt it also needs 'I have fixed the cause', and sends causeFixed", async () => {
    const { onApprove } = await open(
      op(
        "blocked",
        { recovery: info("blocked", "Not enough stock") },
        "failed",
      ),
    );
    expect(
      screen.getByText(/last attempt was refused: Not enough stock/i),
    ).toBeTruthy();
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(true); // cause-fixed still missing
    tick(/fixed the cause/i);
    expect(approveBtn().disabled).toBe(false);
    fireEvent.click(approveBtn());
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({
        acknowledgedAttribution: true,
        causeFixed: true,
      }),
    );
  });

  it("a retryable recovery needs no cause-fixed confirmation", async () => {
    const { onApprove } = await open(op("retryable", {}, "failed"));
    expect(screen.queryByLabelText(/fixed the cause/i)).toBeNull();
    tick(/recorded under my name/i);
    fireEvent.click(approveBtn());
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith({ acknowledgedAttribution: true }),
    );
  });

  it("unmet queue dependencies are listed and block approval, even with every box ticked", async () => {
    await open(
      op("held"),
      ready({
        unmetQueue: [
          {
            kind: "products",
            id: id(),
            waitingOn: {
              entryId: id(),
              command: "MANAGE_PRODUCT",
              status: "pending",
            },
          },
        ],
      }),
    );
    expect(screen.getByText(/Waiting for other work first/)).toBeTruthy();
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(true);
  });

  it("rows missing on the server are listed and block approval", async () => {
    await open(
      op("held"),
      ready({ missingRemote: [{ kind: "customers", id: id() }] }),
    );
    expect(screen.getByText(/Not found on the server/)).toBeTruthy();
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(true);
  });

  it("when the server could not be checked (offline) approval is blocked", async () => {
    await open(op("held"), ready({ remoteChecked: false }));
    expect(screen.getByText(/server could not be checked/i)).toBeTruthy();
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(true);
  });

  it("a malformed operation shows why and cannot be approved", async () => {
    await open(
      op("held"),
      ready({ recoverable: false, reason: "The sale has no items." }),
    );
    expect(screen.getByText("The sale has no items.")).toBeTruthy();
    tick(/recorded under my name/i);
    expect(approveBtn().disabled).toBe(true);
  });

  it("a conflict offers no approval at all", async () => {
    const operation = op(
      "conflict",
      { recovery: info("conflict", "The server already has this operation.") },
      "failed",
    );
    render(
      <RecoveryReviewModal
        operation={operation}
        busy={false}
        loadReview={() => Promise.resolve(ready())}
        onApprove={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/cannot be repeated/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Approve recovery" }),
    ).toBeNull();
    expect(screen.queryByLabelText(/recorded under my name/i)).toBeNull();
  });

  it("a failed approval keeps the dialog open", async () => {
    const onApprove = vi.fn().mockResolvedValue({ ok: false });
    const onClose = vi.fn();
    render(
      <RecoveryReviewModal
        operation={op("held")}
        busy={false}
        loadReview={() => Promise.resolve(ready())}
        onApprove={onApprove}
        onClose={onClose}
      />,
    );
    await screen.findByRole("button", { name: "Approve recovery" });
    tick(/recorded under my name/i);
    fireEvent.click(approveBtn());
    await waitFor(() => expect(onApprove).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cannot be submitted while an approval is already running", async () => {
    const onApprove = vi.fn();
    render(
      <RecoveryReviewModal
        operation={op("held")}
        busy
        loadReview={() => Promise.resolve(ready())}
        onApprove={onApprove}
        onClose={vi.fn()}
      />,
    );
    const btn = (await screen.findByRole("button", {
      name: "Approving…",
    })) as HTMLButtonElement;
    tick(/recorded under my name/i);
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onApprove).not.toHaveBeenCalled();
  });
});

// ─── the actions ──────────────────────────────────────────────────────────────

describe("recoveryErrorMessage", () => {
  it("passes authorization errors through and explains the recovery refusals", () => {
    expect(
      recoveryErrorMessage(
        new SyncNotAuthorizedError("Only a verified shop owner can approve."),
      ),
    ).toBe("Only a verified shop owner can approve.");
    expect(
      recoveryErrorMessage(new RecoveryError("terminal_conflict", "x")),
    ).toMatch(/cannot be recovered again/);
    expect(recoveryErrorMessage(new RecoveryError("dependency", "x"))).toMatch(
      /depends on work/,
    );
    expect(
      recoveryErrorMessage(new RecoveryError("verification_failed", "x")),
    ).toMatch(/Connect to the internet/);
    expect(
      recoveryErrorMessage(new RecoveryError("not_found", "It is gone.")),
    ).toBe("It is gone.");
    expect(recoveryErrorMessage(new Error("raw database text"))).toBe(
      "Something went wrong. Nothing was changed.",
    );
  });
});

describe("useRecoveryActions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  const confirmation = { acknowledgedAttribution: true } as const;

  it("approve: calls the library with the confirmation, then starts a flush", async () => {
    queue.approveRecovery.mockResolvedValue({ recoveryEntryId: "recovery:x" });
    const o = op("held");
    const { result } = renderHook(() => useRecoveryActions(SHOP));
    let outcome: unknown;
    await act(async () => {
      outcome = await result.current.approve(o, confirmation);
    });
    expect(outcome).toEqual({ ok: true });
    expect(queue.approveRecovery).toHaveBeenCalledWith(
      SHOP,
      o.entry.id,
      confirmation,
    );
    expect(queue.notifyQueueChanged).toHaveBeenCalledWith(SHOP);
    expect(toast.success).toHaveBeenCalled();
  });

  it("approve: a refusal is reported in plain words and no flush is started", async () => {
    queue.approveRecovery.mockRejectedValue(
      new RecoveryError("terminal_conflict", "x"),
    );
    const { result } = renderHook(() => useRecoveryActions(SHOP));
    let outcome: { ok: boolean } = { ok: true };
    await act(async () => {
      outcome = await result.current.approve(op("held"), confirmation);
    });
    expect(outcome.ok).toBe(false);
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/cannot be recovered again/),
    );
    expect(queue.notifyQueueChanged).not.toHaveBeenCalled();
  });

  it("a second approval while one is running is ignored (single in-flight)", async () => {
    let release!: () => void;
    queue.approveRecovery.mockImplementation(
      () =>
        new Promise(
          (resolve) => (release = () => resolve({ recoveryEntryId: "k" })),
        ),
    );
    const { result } = renderHook(() => useRecoveryActions(SHOP));
    const o = op("held");
    let first!: Promise<unknown>;
    await act(async () => {
      first = result.current.approve(o, confirmation);
    });
    let second: unknown;
    await act(async () => {
      second = await result.current.approve(o, confirmation);
    });
    expect(second).toEqual({ ok: false, busy: true });
    expect(queue.approveRecovery).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await first;
    });
    expect(result.current.busyKey).toBeNull();
  });

  it("without a shop nothing runs", async () => {
    const { result } = renderHook(() => useRecoveryActions(null));
    let outcome: unknown;
    await act(async () => {
      outcome = await result.current.approve(op("held"), confirmation);
    });
    expect(outcome).toEqual({ ok: false, busy: true });
    expect(queue.approveRecovery).not.toHaveBeenCalled();
  });

  it("dismiss removes only the failed recovery attempt of that operation", async () => {
    queue.dismissFailedRecovery.mockResolvedValue(undefined);
    const o = op("conflict", {}, "failed");
    const { result } = renderHook(() => useRecoveryActions(SHOP));
    await act(async () => {
      await result.current.dismiss(o);
    });
    expect(queue.dismissFailedRecovery).toHaveBeenCalledWith(
      SHOP,
      "recovery:x",
    );
    // nothing to dismiss -> no call
    queue.dismissFailedRecovery.mockClear();
    await act(async () => {
      await result.current.dismiss(op("held"));
    });
    expect(queue.dismissFailedRecovery).not.toHaveBeenCalled();
  });

  it("export reports how many held operations were exported and reports failures", async () => {
    // jsdom cannot navigate: the download link click is a no-op here
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    queue.exportQuarantinedEntries.mockResolvedValueOnce({
      exported_at: "2026-11-13T10:00:00.000Z",
      shop_id: SHOP,
      entries: [{}, {}],
    });
    const { result } = renderHook(() => useRecoveryActions(SHOP));
    await act(async () => {
      await result.current.exportAll();
    });
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringMatching(/Exported 2 held operations/),
    );

    // entries with a recovery in progress are called out in the confirmation
    queue.exportQuarantinedEntries.mockResolvedValueOnce({
      exported_at: "2026-11-13T10:00:00.000Z",
      shop_id: SHOP,
      entries: [{ warning: "w" }, {}],
    });
    await act(async () => {
      await result.current.exportAll();
    });
    expect(toast.success).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /1 has a recovery in progress: do not replay it by hand/,
      ),
    );

    queue.exportQuarantinedEntries.mockRejectedValueOnce(
      new SyncNotAuthorizedError(
        "Only a verified shop owner can export held operations.",
      ),
    );
    await act(async () => {
      await result.current.exportAll();
    });
    expect(toast.error).toHaveBeenCalledWith(
      "Only a verified shop owner can export held operations.",
    );
  });
});

// ─── removing a failed attempt needs a confirmation ───────────────────────────

describe("DismissAttemptModal", () => {
  function open(operation: HeldOperation, busy = false) {
    const props = { onCancel: vi.fn(), onConfirm: vi.fn() };
    render(
      <DismissAttemptModal operation={operation} busy={busy} {...props} />,
    );
    return props;
  }

  it("explains that only the attempt is removed and the original quarantined record stays, unchanged and exportable", () => {
    open(op("blocked", { recovery: info("blocked", "x") }, "failed"));
    expect(
      screen.getByRole("dialog", { name: /Remove failed recovery attempt/ }),
    ).toBeTruthy();
    expect(screen.getByText(/only the failed attempt/i)).toBeTruthy();
    expect(screen.getByText(/stays on this device, unchanged/i)).toBeTruthy();
    expect(screen.getByText(/you can still export it/i)).toBeTruthy();
    expect(
      screen.getByText(/after confirming the cause was fixed/i),
    ).toBeTruthy();
  });

  it("for a conflict it says recovery cannot be repeated (no promise of a new approval)", () => {
    open(op("conflict", { recovery: info("conflict", "x") }, "failed"));
    expect(screen.getByText(/cannot be recovered again/i)).toBeTruthy();
    expect(screen.queryByText(/approve a new recovery/i)).toBeNull();
  });

  it("nothing happens until 'Remove attempt' is pressed; 'Keep it' cancels", () => {
    const props = open(
      op("blocked", { recovery: info("blocked", "x") }, "failed"),
    );
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove attempt" }));
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
  });

  it("both buttons are disabled while an action runs", () => {
    open(op("blocked", { recovery: info("blocked", "x") }, "failed"), true);
    expect(
      (screen.getByRole("button", { name: "Keep it" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Removing…" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
