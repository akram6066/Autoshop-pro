"use client";

/**
 * The restock workspace: lines the owner collected from the Inventory or Low Stock
 * page, kept on this device (localStorage) so nothing is lost when offline or on a
 * reload. Saving is online-only (purchasing is validated on the server).
 *
 * ISOLATION: every workspace is stored under `<userId>:<shopId>`. Another user on the
 * same device, or the same user in another shop, never sees it. Switching shop A to B
 * and back keeps A's draft. Signing out deletes that user's workspaces
 * (`clearForUser`); if the user is unknown at that moment everything is deleted
 * (`clearAll`). The auth user is not persisted, so until it is known `useRestockWorkspace`
 * reports `ready: false` and shows an empty workspace instead of stale data.
 *
 * Group ids and the batch id are generated once per workspace and reused until it is
 * cleared, so a retry after a lost response updates the same purchases instead of
 * creating duplicates.
 */
import { useMemo } from "react";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { selectShopId, selectUser, useAuthStore } from "@/stores/authStore";
import {
  UNASSIGNED,
  groupLines,
  lineKey,
  type CostMode,
  type InvoiceMeta,
  type NewSupplierDraft,
  type RestockLine,
} from "@/lib/purchasing/restock";

export interface AddLineInput {
  productId: string;
  variantId?: string | null;
  name: string;
  size?: string | null;
  sku?: string | null;
  locationId: string;
  currentQty: number;
  minStock?: number;
  quantity?: number;
  supplierKey?: string;
}

export interface Workspace {
  lines: RestockLine[];
  newSuppliers: NewSupplierDraft[];
  invoices: Record<string, InvoiceMeta | undefined>;
  groupIds: Record<string, string>;
  batchId: string;
}

type LinePatch = Partial<Omit<RestockLine, "key" | "productId" | "variantId">>;

interface RestockState {
  workspaces: Record<string, Workspace>;
  addLines: (key: string, items: AddLineInput[]) => void;
  updateLine: (key: string, line: string, patch: LinePatch) => void;
  setQuantity: (key: string, line: string, quantity: number) => void;
  /** Suggestions fill the quantity only while the user has not typed one. */
  applySuggestion: (key: string, line: string, quantity: number) => void;
  removeLine: (key: string, line: string) => void;
  setGroupPreferred: (key: string, supplierKey: string, value: boolean) => void;
  addNewSupplier: (key: string, name: string, phone: string) => string;
  setInvoice: (
    key: string,
    supplierKey: string,
    patch: Partial<InvoiceMeta>,
  ) => void;
  ensureGroupIds: (key: string) => Record<string, string>;
  clear: (key: string) => void;
  /** Sign-out: delete every workspace of this user (all shops). */
  clearForUser: (userId: string) => void;
  clearAll: () => void;
}

const newId = (): string => crypto.randomUUID();

export const workspaceKey = (userId: string, shopId: string): string =>
  `${userId}:${shopId}`;

const emptyWorkspace = (): Workspace => ({
  lines: [],
  newSuppliers: [],
  invoices: {},
  groupIds: {},
  batchId: newId(),
});

/** Shared, never mutated: what an unknown / signed-out user sees. */
const EMPTY: Workspace = Object.freeze({
  lines: [],
  newSuppliers: [],
  invoices: {},
  groupIds: {},
  batchId: "",
}) as Workspace;

export const useRestockStore = create<RestockState>()(
  persist(
    (set, get) => {
      const update = (key: string, fn: (w: Workspace) => Workspace) =>
        set((s) => ({
          workspaces: {
            ...s.workspaces,
            [key]: fn(s.workspaces[key] ?? emptyWorkspace()),
          },
        }));

      return {
        workspaces: {},

        addLines: (key, items) =>
          update(key, (w) => {
            const lines = [...w.lines];
            for (const it of items) {
              const variantId = it.variantId ?? null;
              const k = lineKey(it.productId, variantId, it.locationId);
              if (lines.some((l) => l.key === k)) continue; // already in the workspace: no duplicate line
              lines.push({
                key: k,
                productId: it.productId,
                variantId,
                name: it.name,
                size: it.size ?? null,
                sku: it.sku ?? null,
                locationId: it.locationId,
                currentQty: it.currentQty,
                minStock: it.minStock ?? 0,
                quantity: it.quantity ?? 1,
                quantityEdited: it.quantity !== undefined,
                supplierKey: it.supplierKey ?? UNASSIGNED,
                costMode: "unset",
                unitCost: "",
                makePreferred: false,
              });
            }
            return { ...w, lines };
          }),

        updateLine: (key, line, patch) =>
          update(key, (w) => ({
            ...w,
            lines: w.lines.map((l) =>
              l.key === line ? { ...l, ...patch } : l,
            ),
          })),

        setQuantity: (key, line, quantity) =>
          update(key, (w) => ({
            ...w,
            lines: w.lines.map((l) =>
              l.key === line ? { ...l, quantity, quantityEdited: true } : l,
            ),
          })),

        applySuggestion: (key, line, quantity) =>
          update(key, (w) => ({
            ...w,
            lines: w.lines.map((l) =>
              l.key === line && !l.quantityEdited
                ? { ...l, quantity: Math.max(1, quantity) }
                : l,
            ),
          })),

        removeLine: (key, line) =>
          update(key, (w) => ({
            ...w,
            lines: w.lines.filter((l) => l.key !== line),
          })),

        setGroupPreferred: (key, supplierKey, value) =>
          update(key, (w) => ({
            ...w,
            lines: w.lines.map((l) =>
              l.supplierKey === supplierKey
                ? { ...l, makePreferred: value }
                : l,
            ),
          })),

        addNewSupplier: (key, name, phone) => {
          const id = newId();
          update(key, (w) => ({
            ...w,
            newSuppliers: [...w.newSuppliers, { id, name, phone }],
          }));
          return `new:${id}`;
        },

        setInvoice: (key, supplierKey, patch) =>
          update(key, (w) => ({
            ...w,
            invoices: {
              ...w.invoices,
              [supplierKey]: {
                status: "NOT_ISSUED",
                reference: "",
                date: "",
                notes: "",
                ...w.invoices[supplierKey],
                ...patch,
              },
            },
          })),

        ensureGroupIds: (key) => {
          const w = get().workspaces[key] ?? emptyWorkspace();
          const next = { ...w.groupIds };
          let changed = false;
          for (const g of groupLines(w.lines)) {
            if (!next[g.key]) {
              next[g.key] = newId();
              changed = true;
            }
          }
          if (changed) update(key, (cur) => ({ ...cur, groupIds: next }));
          return next;
        },

        clear: (key) =>
          set((s) => {
            const rest = { ...s.workspaces };
            delete rest[key];
            return { workspaces: rest };
          }),

        clearForUser: (userId) =>
          set((s) => ({
            workspaces: Object.fromEntries(
              Object.entries(s.workspaces).filter(
                ([k]) => !k.startsWith(`${userId}:`),
              ),
            ),
          })),

        clearAll: () => set({ workspaces: {} }),
      };
    },
    {
      name: "kazivida-restock-workspace",
      // v1 stored ONE workspace with no owner (any user could read it). It cannot be attributed
      // to a user, so it is discarded instead of being shown to whoever signs in next.
      version: 2,
      migrate: () => ({ workspaces: {} }),
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ workspaces: s.workspaces }),
    },
  ),
);

export interface RestockWorkspaceApi extends Workspace {
  /** false until the signed-in user and the active shop are both known */
  ready: boolean;
  addLines: (items: AddLineInput[]) => void;
  updateLine: (line: string, patch: LinePatch) => void;
  setQuantity: (line: string, quantity: number) => void;
  applySuggestion: (line: string, quantity: number) => void;
  removeLine: (line: string) => void;
  setGroupPreferred: (supplierKey: string, value: boolean) => void;
  addNewSupplier: (name: string, phone: string) => string;
  setInvoice: (supplierKey: string, patch: Partial<InvoiceMeta>) => void;
  ensureGroupIds: () => Record<string, string>;
  clear: () => void;
}

/** The workspace of the signed-in user in the active shop. Empty and inert until both are known. */
export function useRestockWorkspace(): RestockWorkspaceApi {
  const userId = useAuthStore(selectUser)?.id ?? null;
  const shopId = useAuthStore(selectShopId);
  const key = userId && shopId ? workspaceKey(userId, shopId) : null;
  const stored = useRestockStore((s) => (key ? s.workspaces[key] : undefined));
  const ws = stored ?? EMPTY;

  const actions = useMemo(() => {
    const st = useRestockStore.getState;
    const noop = (): void => undefined;
    if (!key) {
      return {
        addLines: noop,
        updateLine: noop,
        setQuantity: noop,
        applySuggestion: noop,
        removeLine: noop,
        setGroupPreferred: noop,
        addNewSupplier: () => "",
        setInvoice: noop,
        ensureGroupIds: (): Record<string, string> => ({}),
        clear: noop,
      };
    }
    return {
      addLines: (items: AddLineInput[]) => st().addLines(key, items),
      updateLine: (line: string, patch: LinePatch) =>
        st().updateLine(key, line, patch),
      setQuantity: (line: string, q: number) => st().setQuantity(key, line, q),
      applySuggestion: (line: string, q: number) =>
        st().applySuggestion(key, line, q),
      removeLine: (line: string) => st().removeLine(key, line),
      setGroupPreferred: (sk: string, v: boolean) =>
        st().setGroupPreferred(key, sk, v),
      addNewSupplier: (name: string, phone: string) =>
        st().addNewSupplier(key, name, phone),
      setInvoice: (sk: string, patch: Partial<InvoiceMeta>) =>
        st().setInvoice(key, sk, patch),
      ensureGroupIds: () => st().ensureGroupIds(key),
      clear: () => st().clear(key),
    };
  }, [key]);

  return { ...ws, ready: key !== null, ...actions };
}

export type { CostMode };
