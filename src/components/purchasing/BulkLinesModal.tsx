"use client";

import { useMemo, useRef, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { parseCsv, parseFile } from "@/lib/import/inventorySheet";
import type { PickerOption } from "@/lib/purchasing/productPicker";
import {
  MAX_PURCHASE_LINES,
  addableRows,
  isMerged,
  matchBulkRows,
  readBulkTable,
  type BulkResult,
} from "@/lib/purchasing/bulkLines";

export interface BulkLine {
  option: PickerOption;
  quantity: number;
  /** "" = no cost known yet (the owner must enter it before saving). */
  cost: string;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  options: readonly PickerOption[];
  lastCosts: Readonly<Record<string, number>>;
  /** Lines already on the purchase that have a product (the 200-line cap counts them). */
  existingLineCount: number;
  onAdd: (lines: BulkLine[]) => void;
}

const TONE: Record<BulkResult["status"], string> = {
  ok: "var(--color-success)",
  needs_cost: "var(--color-warning)",
  not_found: "var(--color-danger)",
  ambiguous: "var(--color-danger)",
  invalid: "var(--color-danger)",
  conflict: "var(--color-danger)",
};
const BADGE: Record<BulkResult["status"], string> = {
  ok: "Ready",
  needs_cost: "Needs cost",
  not_found: "Not found",
  ambiguous: "Which one?",
  invalid: "Fix row",
  conflict: "Conflict",
};

export function BulkLinesModal(props: Props) {
  return (
    <Modal
      isOpen={props.isOpen}
      onClose={props.onClose}
      title="Add many products"
    >
      {props.isOpen && <BulkLinesBody {...props} />}
    </Modal>
  );
}

function BulkLinesBody({
  onClose,
  options,
  lastCosts,
  existingLineCount,
  onAdd,
}: Props) {
  const [text, setText] = useState("");
  const [table, setTable] = useState<string[][] | null>(null);
  const [note, setNote] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const read = useMemo(() => (table ? readBulkTable(table) : null), [table]);
  const results = useMemo(
    () => (read ? matchBulkRows(read.rows, options, lastCosts) : []),
    [read, options, lastCosts],
  );
  const lines = useMemo(() => addableRows(results), [results]);
  const blocked = results.filter(
    (r) => !isMerged(r) && !(r.status === "ok" || r.status === "needs_cost"),
  ).length;
  const overCap = existingLineCount + lines.length > MAX_PURCHASE_LINES;

  function check() {
    setNote("");
    const t = parseCsv(text);
    if (t.length === 0) return setNote("Paste some rows first.");
    setTable(t);
  }

  async function onFile(file: File) {
    setNote("");
    try {
      const parsed = await parseFile(file);
      if (parsed.rawData.length === 0) return setNote("That file has no rows.");
      setTable([
        parsed.rawHeaders,
        ...parsed.rawData.map((r) => r.map((c) => String(c ?? ""))),
      ]);
    } catch {
      setNote("Could not read that file. Use a .csv or Excel (.xlsx) file.");
    }
  }

  return (
    <div className="space-y-3">
      {!table ? (
        <>
          <p
            className="text-sm"
            style={{ color: "var(--color-ink-secondary)" }}
          >
            Paste rows from Excel or upload a file. One row per product:{" "}
            <strong>SKU, Quantity, Cost</strong>. You can also use{" "}
            <strong>Name</strong> and <strong>Size</strong> instead of the SKU.
            A header row is optional.
          </p>
          <textarea
            className="input font-mono text-xs"
            rows={8}
            aria-label="Rows to add"
            placeholder={
              "SKU\tQty\tCost\nABC-205-55\t4\t6000\nAMR-55B24L\t2\t8500"
            }
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {note && (
            <p
              className="text-sm"
              role="alert"
              style={{ color: "var(--color-danger)" }}
            >
              {note}
            </p>
          )}
          <div className="flex flex-wrap gap-2 justify-end">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.xlsx,.xls,.tsv,.txt"
              hidden
              onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => fileRef.current?.click()}
            >
              Upload file
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!text.trim()}
              onClick={check}
            >
              Check rows
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm" role="status">
            <strong>{lines.length}</strong> ready to add
            {blocked > 0 && (
              <>
                ,{" "}
                <strong style={{ color: "var(--color-danger)" }}>
                  {blocked}
                </strong>{" "}
                need attention (they will be left out)
              </>
            )}
            .
          </p>
          <div
            className="overflow-auto max-h-80 rounded-xl"
            style={{ border: "1px solid var(--color-border-input)" }}
          >
            <table className="w-full text-xs">
              <thead>
                <tr style={{ background: "var(--color-surface-1)" }}>
                  <th className="text-left p-2">#</th>
                  <th className="text-left p-2">Row</th>
                  <th className="text-left p-2">Matches</th>
                  <th className="text-right p-2">Qty</th>
                  <th className="text-right p-2">Cost</th>
                  <th className="text-left p-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <tr
                    key={r.rowNo}
                    style={{ borderTop: "1px solid var(--color-surface-2)" }}
                  >
                    <td className="p-2">{r.rowNo}</td>
                    <td className="p-2">{r.label}</td>
                    <td className="p-2">
                      {r.option
                        ? `${r.option.name}${r.option.detail ? ` — ${r.option.detail}` : ""}`
                        : "—"}
                    </td>
                    <td className="p-2 text-right">{r.quantity || "—"}</td>
                    <td className="p-2 text-right">{r.cost || "—"}</td>
                    <td className="p-2">
                      <span style={{ color: TONE[r.status], fontWeight: 600 }}>
                        {isMerged(r) ? "Merged" : BADGE[r.status]}
                      </span>
                      {r.message && (
                        <div style={{ color: "var(--color-ink-tertiary)" }}>
                          {r.message}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {overCap && (
            <p
              className="text-sm"
              role="alert"
              style={{ color: "var(--color-danger)" }}
            >
              A purchase can have at most {MAX_PURCHASE_LINES} products. Add
              fewer rows, or split them into two purchases.
            </p>
          )}
          <div className="flex flex-wrap gap-2 justify-end">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setTable(null)}
            >
              Back
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={lines.length === 0 || overCap}
              onClick={() => {
                onAdd(
                  lines.map((r) => ({
                    option: r.option!,
                    quantity: r.quantity,
                    cost: r.cost,
                  })),
                );
                onClose();
              }}
            >
              Add {lines.length} line{lines.length !== 1 ? "s" : ""}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
