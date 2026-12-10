/**
 * In-memory stand-in for the Dexie API surface used by lib/sync/queue.ts and
 * lib/db/instance.ts. Shared by every "tab" in a test (one IndexedDB per
 * origin), with serialized read-write transactions and full snapshot rollback
 * on error, mirroring IndexedDB semantics closely enough for queue tests.
 *
 * Not a test file itself (no .test. suffix).
 */

export const TABLE_NAMES = [
  "shops",
  "rooms",
  "products",
  "product_variants",
  "sales",
  "sale_items",
  "stock_movements",
  "sync_queue",
  "purchase_orders",
  "po_items",
  "customers",
  "customer_payments",
  "customer_returns",
  "inventory_levels",
  "stock_transfers",
  "inventory_movements",
] as const;

export type TableName = (typeof TABLE_NAMES)[number];
type Row = { id: string } & Record<string, unknown>;

const clone = <T>(v: T): T => structuredClone(v);

function matches(row: Row, index: string, value: unknown): boolean {
  if (index.startsWith("[") && Array.isArray(value)) {
    const fields = index.slice(1, -1).split("+");
    return fields.every((f, i) => row[f] === value[i]);
  }
  return row[index] === value;
}

function makeTable(map: Map<string, Row>) {
  const collection = (predicate: (r: Row) => boolean) => ({
    toArray: async () => [...map.values()].filter(predicate).map(clone),
    count: async () => [...map.values()].filter(predicate).length,
    primaryKeys: async () =>
      [...map.values()].filter(predicate).map((r) => r.id),
    sortBy: async (field: string) =>
      [...map.values()]
        .filter(predicate)
        .map(clone)
        .sort((a, b) =>
          String(a[field] ?? "").localeCompare(String(b[field] ?? "")),
        ),
    filter: (fn: (r: Row) => boolean) =>
      collection((r) => predicate(r) && fn(r)),
    and: (fn: (r: Row) => boolean) => collection((r) => predicate(r) && fn(r)),
    modify: async (mutator: (r: Row) => void) => {
      let n = 0;
      for (const [k, v] of map) {
        if (!predicate(v)) continue;
        const copy = clone(v);
        mutator(copy);
        map.set(k, copy);
        n++;
      }
      return n;
    },
    delete: async () => {
      let n = 0;
      for (const [k, v] of [...map]) {
        if (predicate(v)) {
          map.delete(k);
          n++;
        }
      }
      return n;
    },
    reverse: () => collection(predicate),
    limit: () => collection(predicate),
  });

  return {
    get: async (id: string) => {
      const v = map.get(id);
      return v ? clone(v) : undefined;
    },
    put: async (row: Row) => {
      map.set(row.id, clone(row));
      return row.id;
    },
    bulkPut: async (rows: Row[]) => {
      for (const r of rows) map.set(r.id, clone(r));
    },
    // Dexie semantics: a key set to undefined is removed from the object.
    update: async (id: string, changes: Record<string, unknown>) => {
      const cur = map.get(id);
      if (!cur) return 0;
      const next: Row = { ...cur };
      for (const [k, v] of Object.entries(changes)) {
        if (v === undefined) delete next[k];
        else next[k] = clone(v);
      }
      map.set(id, next);
      return 1;
    },
    delete: async (id: string) => {
      map.delete(id);
    },
    bulkDelete: async (ids: string[]) => {
      for (const id of ids) map.delete(id);
    },
    clear: async () => {
      map.clear();
    },
    toArray: async () => [...map.values()].map(clone),
    count: async () => map.size,
    filter: (fn: (r: Row) => boolean) => collection(fn),
    toCollection: () => collection(() => true),
    where: (index: string) => ({
      equals: (value: unknown) => collection((r) => matches(r, index, value)),
      below: (value: unknown) =>
        collection((r) => String(r[index] ?? "") < String(value)),
    }),
  };
}

export type MemoryTable = ReturnType<typeof makeTable>;
export type MemoryDexie = Record<TableName, MemoryTable> & {
  _store: Record<TableName, Map<string, Row>>;
  transaction: <R>(
    mode: string,
    tables: unknown,
    fn: () => Promise<R>,
  ) => Promise<R>;
  /** Rows of a table (cloned), for assertions. */
  rows: (name: TableName) => Row[];
};

export function createMemoryDexie(): MemoryDexie {
  const store = Object.fromEntries(
    TABLE_NAMES.map((n) => [n, new Map<string, Row>()]),
  ) as Record<TableName, Map<string, Row>>;

  let chain: Promise<unknown> = Promise.resolve();

  const db = {
    _store: store,
    rows: (name: TableName) => [...store[name].values()].map(clone),
    transaction: <R>(_mode: string, _tables: unknown, fn: () => Promise<R>) => {
      const run = chain.then(async () => {
        const snapshot = Object.fromEntries(
          TABLE_NAMES.map((n) => [n, new Map(clone([...store[n]]))]),
        ) as Record<TableName, Map<string, Row>>;
        try {
          return await fn();
        } catch (err) {
          for (const n of TABLE_NAMES) {
            store[n].clear();
            snapshot[n].forEach((v, k) => store[n].set(k, v));
          }
          throw err;
        }
      });
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  } as unknown as MemoryDexie;

  for (const n of TABLE_NAMES) {
    (db as unknown as Record<string, unknown>)[n] = makeTable(store[n]);
  }
  return db;
}
