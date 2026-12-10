/**
 * What the owner sees in the "Held operations" list: a one-line summary of an
 * operation, and which actions are allowed in which recovery state.
 * PURE (no Dexie, store or network), so the rules the UI shows are unit-tested
 * and the components stay presentational. The UI only SHOWS what is possible;
 * every action is re-authorized in lib/sync (server-verified owner) and the
 * server enforces its own checks.
 */
import type { RecoveryState, SyncCommand } from "@/types/app";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import { isRecoveryEntry, recoveryFacts } from "@/lib/sync/recoveryProtocol";

export type HeldState = "held" | RecoveryState;

export const HELD_STATE_LABEL: Record<HeldState, string> = {
  held: "Held",
  in_progress: "Recovery in progress",
  blocked: "Recovery refused",
  retryable: "Recovery interrupted",
  conflict: "Already recorded by someone else",
  mismatch: "Already recorded with different details",
  completed: "Recovered",
};

export interface HeldOperation {
  entry: SyncCommand;
  state: HeldState;
  /** The operation is one of the four commands and is well formed. */
  recoverable: boolean;
  /** Why it cannot be recovered in the app (export for manual review). */
  whyNot?: string;
  /** Its recovery entry, if one exists. */
  recoveryEntry: SyncCommand | null;
  /** An owner may start (or restart) a recovery from this state. */
  canApprove: boolean;
  /** A FAILED recovery attempt can be removed from the queue. */
  canDismiss: boolean;
  /** A conflict is final: no retry, no re-approval. */
  terminal: boolean;
}

export const heldStateOf = (e: Pick<SyncCommand, "recovery">): HeldState =>
  e.recovery?.state ?? "held";

/** Build the list from the shop's quarantined entries and their recovery entries. */
export function buildHeldOperations(
  quarantined: readonly SyncCommand[],
  recoveryEntries: ReadonlyMap<string, SyncCommand>,
): HeldOperation[] {
  return quarantined
    .filter(
      (e) =>
        isQuarantinedEntry(e) && !isRecoveryEntry(e) && e.recovered_at == null,
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((entry) => {
      const state = heldStateOf(entry);
      const facts = recoveryFacts(entry);
      const recoveryEntry = entry.recovery
        ? (recoveryEntries.get(entry.recovery.entry_id) ?? null)
        : null;
      return {
        entry,
        state,
        recoverable: facts.ok,
        whyNot: facts.ok ? undefined : facts.reason,
        recoveryEntry,
        canApprove:
          facts.ok &&
          (state === "held" || state === "blocked" || state === "retryable"),
        canDismiss:
          recoveryEntry?.status === "failed" &&
          (state === "conflict" ||
            state === "mismatch" ||
            state === "blocked" ||
            state === "retryable"),
        terminal: state === "conflict" || state === "mismatch",
      };
    });
}

// ─── One-line summary ─────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const money = (n: number) =>
  n.toLocaleString(undefined, { maximumFractionDigits: 2 });

/** A short, safe description of what the operation does (no ids). */
export function summarizeOperation(
  entry: Pick<SyncCommand, "command" | "payload">,
): string {
  const p = asObj(entry.payload) ?? {};
  switch (entry.command) {
    case "RECORD_SALE": {
      const sale = asObj(p.sale);
      const items = Array.isArray(p.items) ? p.items : [];
      const total = num(sale?.total_amount);
      const n = items.length;
      return `Sale of ${n} item${n === 1 ? "" : "s"}${total !== null ? `, total ${money(total)}` : ""}`;
    }
    case "RECORD_CUSTOMER_PAYMENT": {
      const amount = num(asObj(p.payment)?.amount);
      return amount !== null
        ? `Customer payment of ${money(amount)}`
        : "Customer payment";
    }
    case "RECORD_INVENTORY_MOVEMENT": {
      const mv = asObj(p.movement);
      const q = num(mv?.quantity);
      const type =
        typeof mv?.movement_type === "string" ? mv.movement_type : "";
      return `Stock movement${type ? ` (${type.toLowerCase().replace(/_/g, " ")})` : ""}${q !== null ? `, quantity ${q}` : ""}`;
    }
    case "PROCESS_CUSTOMER_RETURN": {
      const ret = asObj(p.return) ?? p;
      const q = num(ret.quantity);
      return `Customer return${q !== null ? ` of ${q} unit${q === 1 ? "" : "s"}` : ""}`;
    }
    default:
      return "Operation";
  }
}
