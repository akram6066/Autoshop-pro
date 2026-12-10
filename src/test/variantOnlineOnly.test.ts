// @vitest-environment node
/**
 * Editing and deleting a size are ONLINE-ONLY. There is deliberately no sync
 * command for them: nothing can be queued, replayed or applied optimistically
 * while offline (only variant CREATION and stock MOVEMENTS have offline paths).
 *
 * The server refuses unknown commands, so even a hand-made queue entry cannot
 * reach update_product_variant / delete_product_variant through /api/sync.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import { handlerFor } from "@/app/api/sync/_lib/commandHandlers";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";

const SRC = resolve(__dirname, "..");
const USER = "00000000-0000-4000-8000-0000000000aa";
const SHOP = "11111111-1111-4111-8111-111111111111";
const VARIANT = "44444444-4444-4444-8444-444444444441";

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "test" || name === "node_modules") continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("variant update and delete have no queue path", () => {
  it("the server has no handler for them", () => {
    expect(handlerFor("UPDATE_VARIANT")).toBeUndefined();
    expect(handlerFor("DELETE_VARIANT")).toBeUndefined();
  });

  for (const command of ["UPDATE_VARIANT", "DELETE_VARIANT"]) {
    it(`a ${command} entry sent to /api/sync is refused as an unknown command and reaches no RPC`, async () => {
      const rpc = vi.fn();
      const from = vi.fn();
      const r = await runSyncCommand(
        {
          id: "22222222-2222-4222-8222-222222222222",
          owner_user_id: USER,
          command,
          payload: { variantId: VARIANT, changes: { price: 1 } },
          created_at: "2026-11-23T08:00:00.000Z",
        },
        {
          user: { id: USER } as never,
          supabase: { rpc, from } as never,
          shopId: SHOP,
        },
      );
      expect(r.success).toBe(false);
      expect(r.error).toBe(`Unknown command: ${command}`);
      expect(rpc).not.toHaveBeenCalled();
      expect(from).not.toHaveBeenCalled();
    });
  }

  it("neither command name exists anywhere in application code", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      if (
        /\b(UPDATE_VARIANT|DELETE_VARIANT)\b/.test(readFileSync(file, "utf8"))
      )
        offenders.push(relative(SRC, file));
    }
    expect(offenders).toEqual([]);
  });

  it("useVariants.ts enqueues only CREATE_VARIANTS", () => {
    const text = readFileSync(join(SRC, "hooks/useVariants.ts"), "utf8");
    const queued = [
      ...text.matchAll(/enqueue\(\s*\n?\s*[\w.]+,\s*\n?\s*"([A-Z_]+)"/g),
    ].map((m) => m[1]);
    expect(queued).toEqual(["CREATE_VARIANTS"]);
  });

  it("useUpdateVariant / useDeleteVariant never touch the local database before the server answers", () => {
    const text = readFileSync(join(SRC, "hooks/useVariants.ts"), "utf8");
    for (const hook of ["useUpdateVariant", "useDeleteVariant"]) {
      const body = text.slice(text.indexOf(`export function ${hook}`));
      const end = body.indexOf("\nexport function", 10);
      const fn = end === -1 ? body : body.slice(0, end);
      const rpcAt = fn.indexOf("supabase.rpc(");
      const firstLocal = fn.search(
        /getDb\(\)|db\.(product_variants|transaction)/,
      );
      expect(rpcAt, hook).toBeGreaterThan(-1);
      expect(firstLocal, hook).toBeGreaterThan(rpcAt);
      expect(fn, hook).not.toMatch(/transaction\(/);
      expect(fn, hook).not.toMatch(/enqueue\(/);
    }
  });
});
