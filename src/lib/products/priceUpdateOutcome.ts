import { friendlyError } from "@/lib/api/errors";

export type PriceUpdateOutcome = { ok: true } | { ok: false; message: string };

/**
 * Runs a price update that follows a restock and reports whether it really
 * applied. useUpdateProduct resolves (it does not throw) with
 * `{ status: "error" }` when the server refuses, so the result has to be
 * inspected; a thrown error is handled the same way. The restock itself is
 * never undone or re-counted by this: the stock was added either way.
 */
export async function settlePriceUpdate(
  run: () => Promise<{ status: string; error?: unknown }>,
): Promise<PriceUpdateOutcome> {
  try {
    const res = await run();
    if (res.status === "error") {
      return {
        ok: false,
        message: friendlyError(res.error, "The price could not be updated."),
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      message: friendlyError(err, "The price could not be updated."),
    };
  }
}
