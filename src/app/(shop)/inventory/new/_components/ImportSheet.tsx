"use client";

import { useState, useRef, useMemo } from "react";
import { generateSku } from "@/lib/sku";
import { useCanSetPrices } from "@/hooks/useCanSetPrices";
import { useCan } from "@/hooks/useCan";
import {
  useAuthStore,
  selectShopId,
  selectPurchasingEnabled,
} from "@/stores/authStore";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { OpeningStockSource, type StockSourceMode } from "./OpeningStockSource";
import {
  FIELD_LABEL,
  NUM_FIELDS,
  TEMPLATE_CSV,
  buildRow,
  detectFields,
  ignoredColumns,
  isIntegerField,
  markDuplicates,
  parseEditedNumber,
  parseFile,
  type ColumnOverrides,
  type ExistingProduct,
  type ImportRow,
  type NumField,
  type ParseResult,
  type RoomRef,
  type RowEdit,
  type SheetField,
} from "@/lib/import/inventorySheet";
import { ImportRestockModal, type ImportMode } from "./ImportRestockModal";

export type { ImportRow } from "@/lib/import/inventorySheet";
export type { ImportMode } from "./ImportRestockModal";

/** A purchase can hold at most 200 lines (server rule), so a "bought" import is capped the same. */
export const MAX_BOUGHT_LINES = 200;

export interface ImportOptions {
  mode: ImportMode;
  updatePrice: boolean;
  /** Set when the owner said "I bought this from a supplier": stock is recorded as one received purchase. */
  bought?: { supplierId: string };
}

interface Props {
  defaultCategory: string;
  existingCategories: string[];
  rooms: RoomRef[];
  /** Products already in the shop — used to offer a restock instead of a duplicate. */
  existingProducts: ExistingProduct[];
  onImport: (rows: ImportRow[], options: ImportOptions) => void;
  onCancel: () => void;
}

// Columns the user may map by hand when the header wasn't recognised.
const MAPPABLE_FIELDS: SheetField[] = [
  "name",
  "size",
  "sku",
  "category",
  "location",
  "quantity",
  "min_stock",
  "price",
];
const REQUIRED_FIELDS = new Set<SheetField>(["name", "size"]);

function unmappedOptionLabel(field: SheetField): string {
  if (REQUIRED_FIELDS.has(field)) return "— select column —";
  if (field === "location") return "— not in my file (use default location) —";
  if (field === "category") return "— not in my file (use default category) —";
  if (field === "sku") return "— not in my file (auto-generate) —";
  return "— not in my file (use 0) —";
}

function downloadTemplate() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([TEMPLATE_CSV], { type: "text/csv" }));
  a.download = "inventory-template.csv";
  a.click();
}

async function downloadExcelTemplate() {
  try {
    const { generateExcelTemplate } =
      await import("@/lib/import/inventorySheet");
    const bytes = await generateExcelTemplate();
    const blob = new Blob([bytes.buffer as ArrayBuffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "inventory-template.xlsx";
    a.click();
  } catch {
    downloadTemplate();
  }
}

// ── Numeric preview cell ─────────────────────────────────────────────────────

const AMBER_BORDER = "#fbbf24";
const AMBER_BG = "#fffbeb";

function NumCell({
  field,
  row,
  width,
  onChange,
  disabled = false,
}: {
  field: NumField;
  row: ImportRow;
  width: number;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const invalidText = row.invalidFields?.[field];
  const isInvalid = invalidText !== undefined;
  const isEmpty = !!row.emptyFields?.includes(field);

  const title = isInvalid
    ? `"${invalidText}" in your sheet is not a valid ${
        isIntegerField(field) ? "whole number" : "number"
      }. Enter the correct value.`
    : isEmpty
      ? "Empty in your sheet — will be saved as 0. Edit if needed."
      : undefined;

  return (
    <input
      className="input"
      type="number"
      min={0}
      step={isIntegerField(field) ? 1 : "any"}
      title={disabled ? "Only owners set prices" : title}
      disabled={disabled}
      aria-label={FIELD_LABEL[field]}
      aria-invalid={isInvalid || undefined}
      value={isInvalid ? "" : row[field]}
      placeholder={isInvalid ? "?" : "0"}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) =>
        onChange(parseEditedNumber(e.target.value, isIntegerField(field)))
      }
      style={{
        width,
        fontSize: "0.8125rem",
        padding: "5px 8px",
        borderColor: isInvalid
          ? "var(--color-danger)"
          : isEmpty
            ? AMBER_BORDER
            : undefined,
        background: isInvalid
          ? "var(--color-danger-light)"
          : isEmpty
            ? AMBER_BG
            : undefined,
      }}
    />
  );
}

// ── Component ────────────────────────────────────────────────────────────────

export function ImportSheet({
  defaultCategory,
  existingCategories,
  rooms,
  existingProducts,
  onImport,
  onCancel,
}: Props) {
  // `result` is the sheet exactly as read and is never mutated. Everything the
  // user changes lives in `edits` / `removed` / `overrides`, and the preview
  // rows are derived from all of them — so edits can't be lost on re-render.
  const [result, setResult] = useState<ParseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [fileError, setFileError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const canSetPrices = useCanSetPrices();
  const shopId = useAuthStore(selectShopId);
  const isOwner = useCan("manage_purchases");
  const purchasingEnabled = useAuthStore(selectPurchasingEnabled);
  const { isOnline } = useOnlineStatus();
  // Buying cost and "I bought this" only exist for owners with purchasing on.
  const showCost = isOwner && purchasingEnabled;
  const [stockMode, setStockMode] = useState<StockSourceMode>("have");
  const [stockSupplierId, setStockSupplierId] = useState("");
  const [importProblem, setImportProblem] = useState("");

  const [overrides, setOverrides] = useState<ColumnOverrides>({});
  const [edits, setEdits] = useState<Record<string, RowEdit>>({});
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());

  // Location used for rows whose sheet has no location (or a blank cell).
  const [chosenRoomId, setChosenRoomId] = useState("");
  const defaultRoomId =
    rooms.find((r) => r.id === chosenRoomId)?.id ?? rooms[0]?.id ?? "";
  const [showRestockModal, setShowRestockModal] = useState(false);

  const rows = useMemo<ImportRow[]>(() => {
    if (!result) return [];
    const ctx = { rooms, defaultRoomId };
    const built: ImportRow[] = [];
    result.rawData.forEach((cells, i) => {
      if (removed.has(`import-${i}`)) return;
      built.push(
        buildRow(
          result.rawHeaders,
          cells,
          overrides,
          defaultCategory,
          i,
          // Staff: the sheet's price is ignored (confirmed 0), so an empty or
          // unreadable price cell can't block a row they are unable to edit.
          canSetPrices
            ? edits[`import-${i}`]
            : { ...edits[`import-${i}`], price: 0 },
          ctx,
        ),
      );
    });
    return markDuplicates(built, existingProducts);
  }, [
    result,
    overrides,
    edits,
    removed,
    defaultCategory,
    rooms,
    defaultRoomId,
    existingProducts,
    canSetPrices,
  ]);

  function resetAll() {
    setResult(null);
    setOverrides({});
    setEdits({});
    setRemoved(new Set());
    setFileError("");
    if (fileRef.current) fileRef.current.value = "";
  }

  async function processFile(file: File) {
    setLoading(true);
    resetAll();
    try {
      const parsed = await parseFile(file);
      if (parsed.rawData.length === 0) {
        setFileError(
          "No data found. Make sure your file has Name and Size columns with product rows.",
        );
      } else {
        setResult(parsed);
      }
    } catch (err) {
      setFileError(
        err instanceof Error && /too large/i.test(err.message)
          ? err.message
          : "Could not read file. Supported formats: .xlsx, .xls, .csv, .cvc, .tsv, .ods",
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    await processFile(file);
  }

  function updateRow(key: string, patch: RowEdit) {
    setEdits((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  function removeRow(key: string) {
    setRemoved((prev) => new Set(prev).add(key));
  }

  // Columns whose header wasn't recognised and haven't been mapped by hand.
  const detectedFields = useMemo(
    () => (result ? detectFields(result.rawHeaders) : new Set<SheetField>()),
    [result],
  );
  const undetectedFields = MAPPABLE_FIELDS.filter(
    (f) => !detectedFields.has(f),
  );

  const existingLower = existingCategories.map((c) => c.toLowerCase());
  const newCategories = [
    ...new Set(
      rows
        .map((r) => r.category.trim())
        .filter((c) => c && !existingLower.includes(c.toLowerCase())),
    ),
  ];

  const existingRoomNamesLower = rooms.map((r) => r.name.trim().toLowerCase());
  const newLocations = [
    ...new Set(
      rows
        .filter((r) => r.room_id === "" && r.location.trim() !== "")
        .map((r) => r.location.trim())
        .filter((loc) => !existingRoomNamesLower.includes(loc.toLowerCase())),
    ),
  ];

  const validRows = rows.filter((r) => !r.error);
  const errorCount = rows.length - validRows.length;
  const hasRows = rows.length > 0;
  const restockRows = validRows.filter((r) => r.existing);
  const newRows = validRows.filter((r) => !r.existing);
  const showStockSource = showCost && validRows.some((r) => r.quantity > 0);
  const bought = showStockSource && stockMode === "bought";
  const notImported = result
    ? ignoredColumns(result.rawHeaders, overrides)
    : [];
  const sheetHasLocation = result
    ? detectFields(result.rawHeaders).has("location") ||
      overrides.location !== undefined
    : false;

  // Staff never submit prices: every row is imported at 0 (the owner prices it
  // later) and an existing product's price is never updated from a sheet.
  function emitImport(rowsToImport: ImportRow[], options: ImportOptions) {
    const withSource: ImportOptions =
      bought && stockSupplierId
        ? { ...options, bought: { supplierId: stockSupplierId } }
        : options;
    // Cost is an owner-only field: never send one for a non-owner (the server refuses it too).
    const cleaned = showCost
      ? rowsToImport
      : rowsToImport.map((r) => ({ ...r, cost: "" }));
    if (canSetPrices) return onImport(cleaned, withSource);
    onImport(
      cleaned.map((r) => ({ ...r, price: 0 })),
      { ...withSource, updatePrice: false },
    );
  }

  /** Why a "bought" import cannot start yet (checked BEFORE anything is written). */
  function boughtProblem(): string {
    if (!bought) return "";
    if (!stockSupplierId)
      return "Choose the supplier, or pick “Already in my shop”.";
    if (!isOnline)
      return "You are offline. Recording a purchase needs internet. Connect, or pick “Already in my shop”.";
    const buying = validRows.filter((r) => r.quantity > 0);
    if (buying.length > MAX_BOUGHT_LINES)
      return `A purchase can have at most ${MAX_BOUGHT_LINES} products. Split the file, or pick “Already in my shop”.`;
    if (buying.some((r) => r.room_id === ""))
      return "To record a purchase every row needs an existing location. Pick one for each row (new locations are not created in this mode).";
    if (new Set(buying.map((r) => r.room_id)).size > 1)
      return "A purchase is delivered to one location. Put all rows in the same location, or import them in separate files.";
    return "";
  }

  function startImport() {
    const problem = boughtProblem();
    setImportProblem(problem);
    if (problem) return;
    if (restockRows.length > 0) {
      setShowRestockModal(true);
      return;
    }
    emitImport(validRows, { mode: "restock", updatePrice: false });
  }

  // Empty numeric cells that will be saved as 0 (per column + totals).
  const emptyByField = NUM_FIELDS.map((f) => ({
    field: f,
    count: rows.filter((r) => r.emptyFields?.includes(f)).length,
  })).filter((x) => x.count > 0);
  const emptyCellCount = emptyByField.reduce((n, x) => n + x.count, 0);

  const textInputStyle = (minWidth: number): React.CSSProperties => ({
    minWidth,
    fontSize: "0.8125rem",
    padding: "5px 8px",
  });

  return (
    <div style={{ width: "100%" }}>
      {/* ── Info banner ── */}
      <div
        style={{
          background: "var(--color-surface-1)",
          border: "1px solid var(--color-border-input)",
          borderRadius: 10,
          padding: "14px 16px",
          marginBottom: 20,
          display: "flex",
          alignItems: "flex-start",
          gap: 12,
        }}
      >
        <svg
          width="18"
          height="18"
          fill="none"
          viewBox="0 0 24 24"
          style={{
            flexShrink: 0,
            marginTop: 1,
            color: "var(--color-brand-500)",
          }}
        >
          <circle
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <path
            d="M12 8v4m0 4h.01"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
        <div style={{ flex: 1 }}>
          <p
            className="text-sm font-medium"
            style={{ color: "var(--color-ink-primary)", marginBottom: 4 }}
          >
            Expected columns
          </p>
          <p
            className="text-xs"
            style={{ color: "var(--color-ink-tertiary)", lineHeight: 1.6 }}
          >
            <strong>name</strong> · <strong>size</strong> · location · quantity
            · price · sku (optional) · category · min_stock
          </p>
          <p
            className="text-xs mt-1"
            style={{ color: "var(--color-ink-tertiary)" }}
          >
            Your file is imported exactly as written. Empty quantity, min stock
            or price cells are set to <strong>0</strong> and highlighted, and
            you can edit anything in the preview before saving. Add a{" "}
            <strong>location</strong> column (matching one of your location
            names) to put each product in its own location.
          </p>
          <div
            style={{
              display: "flex",
              gap: 8,
              marginTop: 8,
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              onClick={downloadExcelTemplate}
              className="btn btn-ghost btn-sm"
              style={{ padding: "3px 10px", fontSize: "0.75rem" }}
            >
              <svg
                width="12"
                height="12"
                fill="none"
                viewBox="0 0 24 24"
                style={{ marginRight: 4 }}
              >
                <path
                  d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Download Excel template (.xlsx)
            </button>
            <button
              type="button"
              onClick={downloadTemplate}
              className="btn btn-ghost btn-sm"
              style={{ padding: "3px 10px", fontSize: "0.75rem" }}
            >
              <svg
                width="12"
                height="12"
                fill="none"
                viewBox="0 0 24 24"
                style={{ marginRight: 4 }}
              >
                <path
                  d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              Download CSV template (.csv)
            </button>
          </div>
        </div>
      </div>

      {/* ── File picker ── */}
      {!result && (
        <div
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDragEnter={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!loading) setIsDragging(true);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setIsDragging(false);
            if (loading) return;
            const file = e.dataTransfer.files?.[0];
            if (file) {
              void processFile(file);
            }
          }}
          style={{
            border: isDragging
              ? "2px dashed var(--color-brand-500)"
              : "2px dashed var(--color-border-input)",
            borderRadius: 12,
            padding: "48px 24px",
            textAlign: "center",
            cursor: loading ? "default" : "pointer",
            background: isDragging ? "var(--color-brand-50)" : "transparent",
            transition: "border-color 0.15s, background 0.15s",
            marginBottom: 16,
          }}
          onMouseEnter={(e) => {
            if (loading || isDragging) return;
            (e.currentTarget as HTMLDivElement).style.borderColor =
              "var(--color-brand-400)";
            (e.currentTarget as HTMLDivElement).style.background =
              "var(--color-brand-50)";
          }}
          onMouseLeave={(e) => {
            if (isDragging) return;
            (e.currentTarget as HTMLDivElement).style.borderColor =
              "var(--color-border-input)";
            (e.currentTarget as HTMLDivElement).style.background =
              "transparent";
          }}
        >
          <svg
            width="36"
            height="36"
            fill="none"
            viewBox="0 0 24 24"
            style={{
              margin: "0 auto 12px",
              color: "var(--color-ink-tertiary)",
            }}
          >
            <path
              d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <p
            className="text-sm font-medium"
            style={{ color: "var(--color-ink-primary)", marginBottom: 4 }}
          >
            {loading
              ? "Reading file…"
              : "Click or drag & drop to upload spreadsheet"}
          </p>
          <p className="text-xs" style={{ color: "var(--color-ink-tertiary)" }}>
            Supports Excel (.xlsx, .xls, .xlsm, .xlsb), CSV (.csv, .cvc, .tsv,
            .txt), and OpenDocument (.ods)
          </p>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls,.csv,.cvc,.tsv,.txt,.ods,.xlsm,.xlsb,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv,text/plain,text/tab-separated-values,application/vnd.oasis.opendocument.spreadsheet,application/vnd.ms-excel.sheet.macroEnabled.12,application/vnd.ms-excel.sheet.binary.macroEnabled.12"
            style={{ display: "none" }}
            onChange={handleFile}
          />
        </div>
      )}

      {fileError && (
        <p className="text-sm mb-4" style={{ color: "var(--color-danger)" }}>
          {fileError}
        </p>
      )}

      {/* ── Column mapping (only for columns we could not recognise) ── */}
      {result && undetectedFields.length > 0 && (
        <div
          style={{
            background: "#fff7ed",
            border: "1px solid #fed7aa",
            borderRadius: 10,
            padding: "16px 18px",
            marginBottom: 18,
          }}
        >
          <p
            className="text-sm font-semibold"
            style={{ color: "#9a3412", marginBottom: 4 }}
          >
            Some columns were not recognised
          </p>
          <p
            className="text-xs"
            style={{ color: "#c2410c", marginBottom: 14, lineHeight: 1.6 }}
          >
            Your file has:{" "}
            {result.rawHeaders.map((h, i) => (
              <code
                key={i}
                style={{
                  background: "#ffedd5",
                  padding: "1px 5px",
                  borderRadius: 3,
                  fontFamily: "var(--font-mono)",
                  fontSize: "0.7rem",
                  marginRight: 4,
                }}
              >
                {h || "(blank)"}
              </code>
            ))}
            <br />
            Pick the matching column below. Quantity, min stock and price are
            optional — if your file doesn&apos;t have them, they are saved as 0.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
            {undetectedFields.map((field) => (
              <div key={field}>
                <label
                  className="text-xs font-semibold"
                  style={{
                    display: "block",
                    marginBottom: 4,
                    color: "var(--color-ink-primary)",
                  }}
                >
                  {FIELD_LABEL[field]} column
                  {REQUIRED_FIELDS.has(field) ? " *" : ""}
                </label>
                <select
                  className="input"
                  style={{ fontSize: "0.8125rem", minWidth: 180 }}
                  value={overrides[field] ?? ""}
                  onChange={(e) => {
                    const idx =
                      e.target.value === ""
                        ? undefined
                        : Number(e.target.value);
                    setOverrides((prev) => ({ ...prev, [field]: idx }));
                  }}
                >
                  <option value="">{unmappedOptionLabel(field)}</option>
                  {result.rawHeaders.map((h, i) => (
                    <option key={i} value={i}>
                      {h || `(column ${i + 1})`}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Preview table ── */}
      {hasRows && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              marginBottom: 12,
            }}
          >
            <div>
              <p
                className="text-sm font-medium"
                style={{ color: "var(--color-ink-primary)" }}
              >
                {rows.length} row{rows.length !== 1 ? "s" : ""} found
                {errorCount > 0 && (
                  <span style={{ color: "var(--color-danger)", marginLeft: 8 }}>
                    · {errorCount} with errors
                  </span>
                )}
              </p>
              <p
                className="text-xs"
                style={{ color: "var(--color-ink-tertiary)" }}
              >
                Review and edit before importing.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={resetAll}
            >
              Change file
            </button>
          </div>

          {/* Default location + columns we did not import */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 12,
              marginBottom: 14,
            }}
          >
            <label
              className="text-xs font-semibold"
              style={{ color: "var(--color-ink-primary)" }}
            >
              {sheetHasLocation
                ? "Location (change to apply to all rows)"
                : "Location for all products (no location column in file)"}
            </label>
            <select
              className="input"
              aria-label="Default location"
              style={{ fontSize: "0.8125rem", minWidth: 160, width: "auto" }}
              value={defaultRoomId}
              onChange={(e) => {
                const nextRoomId = e.target.value;
                setChosenRoomId(nextRoomId);
                if (result) {
                  setEdits((prev) => {
                    const next = { ...prev };
                    result.rawData.forEach((_, i) => {
                      const key = `import-${i}`;
                      next[key] = { ...next[key], room_id: nextRoomId };
                    });
                    return next;
                  });
                }
              }}
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>

          {notImported.length > 0 && (
            <div
              role="status"
              style={{
                background: "var(--color-surface-1)",
                border: "1px solid var(--color-border-input)",
                borderRadius: 10,
                padding: "10px 14px",
                marginBottom: 14,
                fontSize: "0.8125rem",
                lineHeight: 1.6,
                color: "var(--color-ink-secondary)",
              }}
            >
              <strong>Not imported</strong> (Kazivida has no field for{" "}
              {notImported.length === 1 ? "this column" : "these columns"}
              ):{" "}
              {notImported.map((h) => (
                <code
                  key={h}
                  style={{
                    background: "var(--color-surface-2)",
                    padding: "1px 5px",
                    borderRadius: 4,
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.75rem",
                    marginRight: 4,
                  }}
                >
                  {h}
                </code>
              ))}
              <br />
              If one of them is quantity, price, location etc. under a different
              name, map it in the box at the top.
            </div>
          )}

          {restockRows.length > 0 && (
            <div
              role="status"
              style={{
                background: "rgba(37, 99, 235, 0.07)",
                border: "1px solid rgba(37, 99, 235, 0.25)",
                borderRadius: 10,
                padding: "10px 14px",
                marginBottom: 14,
                fontSize: "0.8125rem",
                lineHeight: 1.5,
                color: "var(--color-ink-secondary)",
              }}
            >
              📦 <strong>{restockRows.length}</strong> product
              {restockRows.length !== 1 ? "s are" : " is"} already in your store
              and <strong>{newRows.length}</strong> new. You will be asked
              whether to restock the existing ones before anything is saved.
            </div>
          )}

          {/* Empty cells → 0 notice */}
          {emptyCellCount > 0 && (
            <div
              role="status"
              style={{
                display: "flex",
                gap: 10,
                background: AMBER_BG,
                border: "1px solid #fde68a",
                borderRadius: 10,
                padding: "12px 14px",
                marginBottom: 14,
              }}
            >
              <svg
                width="16"
                height="16"
                fill="none"
                viewBox="0 0 24 24"
                style={{ flexShrink: 0, marginTop: 1, color: "#d97706" }}
              >
                <circle
                  cx="12"
                  cy="12"
                  r="10"
                  stroke="currentColor"
                  strokeWidth="1.75"
                />
                <path
                  d="M12 8v4m0 4h.01"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
              <p
                style={{
                  fontSize: "0.8125rem",
                  color: "#92400e",
                  margin: 0,
                  lineHeight: 1.5,
                }}
              >
                <strong>
                  {emptyCellCount} empty cell{emptyCellCount !== 1 ? "s" : ""}{" "}
                  will be saved as 0
                </strong>{" "}
                (
                {emptyByField
                  .map((x) => `${FIELD_LABEL[x.field]}: ${x.count}`)
                  .join(" · ")}
                ). They are highlighted below — edit them now if you know the
                real value, or import as-is.
              </p>
            </div>
          )}

          <div
            style={{
              overflowX: "auto",
              borderRadius: 10,
              border: "1px solid var(--color-border-input)",
              marginBottom: 16,
            }}
          >
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                fontSize: "0.8125rem",
                minWidth: 700,
              }}
            >
              <thead>
                <tr style={{ background: "var(--color-surface-1)" }}>
                  {[
                    "Name *",
                    "Size *",
                    "SKU",
                    "Category",
                    "Location *",
                    "Qty",
                    "Min",
                    "Price",
                    ...(showCost ? ["Buying cost"] : []),
                    "",
                  ].map((h, i) => (
                    <th
                      key={i}
                      style={{
                        padding: "9px 12px",
                        textAlign: "left",
                        fontWeight: 600,
                        color: "var(--color-ink-tertiary)",
                        fontSize: "0.75rem",
                        borderBottom: "1px solid var(--color-border-input)",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const categoryIsNew = !existingLower.includes(
                    row.category.trim().toLowerCase(),
                  );
                  const locationIsNew =
                    row.room_id === "" && row.location.trim() !== "";
                  const locationMissing =
                    row.room_id === "" && row.location.trim() === "";
                  return (
                    <tr
                      key={row._key}
                      style={{
                        borderBottom: "1px solid var(--color-surface-2)",
                        background: row.error
                          ? "var(--color-danger-light)"
                          : "var(--color-surface-0)",
                      }}
                    >
                      <td style={{ padding: "6px 8px" }}>
                        <input
                          className="input"
                          aria-label="Name"
                          style={textInputStyle(150)}
                          value={row.name}
                          onChange={(e) =>
                            updateRow(row._key, { name: e.target.value })
                          }
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <input
                          className="input"
                          aria-label="Size"
                          style={textInputStyle(110)}
                          value={row.size}
                          onChange={(e) =>
                            updateRow(row._key, { size: e.target.value })
                          }
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <input
                          className="input"
                          aria-label="SKU"
                          style={{
                            ...textInputStyle(110),
                            fontSize: "0.75rem",
                            fontFamily: "var(--font-mono)",
                          }}
                          value={row.sku}
                          placeholder={generateSku(row.name, row.size)}
                          onChange={(e) =>
                            updateRow(row._key, { sku: e.target.value })
                          }
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <input
                          className="input"
                          aria-label="Category"
                          style={{
                            ...textInputStyle(100),
                            borderColor: categoryIsNew
                              ? AMBER_BORDER
                              : undefined,
                            background: categoryIsNew ? AMBER_BG : undefined,
                          }}
                          value={row.category}
                          onChange={(e) =>
                            updateRow(row._key, { category: e.target.value })
                          }
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <select
                          className="input"
                          aria-label="Location"
                          title={
                            locationIsNew
                              ? `New location "${row.location}" will be created on import, or pick an existing location.`
                              : undefined
                          }
                          aria-invalid={locationMissing || undefined}
                          style={{
                            ...textInputStyle(120),
                            borderColor: locationMissing
                              ? "var(--color-danger)"
                              : locationIsNew
                                ? AMBER_BORDER
                                : undefined,
                            background: locationMissing
                              ? "var(--color-danger-light)"
                              : locationIsNew
                                ? AMBER_BG
                                : undefined,
                          }}
                          value={row.room_id}
                          onChange={(e) =>
                            updateRow(row._key, { room_id: e.target.value })
                          }
                        >
                          {row.room_id === "" && (
                            <option value="">
                              {row.location
                                ? `+ New: ${row.location}`
                                : "Select location"}
                            </option>
                          )}
                          {rooms.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <NumCell
                          field="quantity"
                          row={row}
                          width={70}
                          onChange={(v) => updateRow(row._key, { quantity: v })}
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <NumCell
                          field="min_stock"
                          row={row}
                          width={60}
                          onChange={(v) =>
                            updateRow(row._key, { min_stock: v })
                          }
                        />
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <NumCell
                          field="price"
                          row={row}
                          width={90}
                          disabled={!canSetPrices}
                          onChange={(v) => updateRow(row._key, { price: v })}
                        />
                      </td>
                      {showCost && (
                        <td style={{ padding: "6px 8px" }}>
                          <input
                            className="input"
                            aria-label="Buying cost"
                            inputMode="decimal"
                            placeholder="unknown"
                            title="What you pay the supplier. Leave empty if you don't know it yet."
                            style={{
                              ...textInputStyle(90),
                              borderColor:
                                row.error === "Fix buying cost"
                                  ? "var(--color-danger)"
                                  : undefined,
                            }}
                            value={row.cost}
                            onChange={(e) =>
                              updateRow(row._key, { cost: e.target.value })
                            }
                          />
                        </td>
                      )}
                      <td
                        style={{
                          padding: "6px 8px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {row.existing && !row.error && (
                          <span
                            title={`Already in your store as "${row.existing.name}"${
                              row.existing.size ? ` (${row.existing.size})` : ""
                            }, SKU ${row.existing.sku}. Importing will offer to restock it.`}
                            style={{
                              color: "var(--color-brand-600, #2563eb)",
                              fontSize: "0.75rem",
                              fontWeight: 600,
                              marginRight: 6,
                            }}
                          >
                            In store · {row.existing.quantity}
                          </span>
                        )}
                        {row.error && (
                          <span
                            style={{
                              color: "var(--color-danger)",
                              fontSize: "0.75rem",
                              fontWeight: 600,
                              marginRight: 6,
                            }}
                          >
                            ⚠ {row.error}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => removeRow(row._key)}
                          style={{
                            background: "none",
                            border: "none",
                            cursor: "pointer",
                            color: "var(--color-ink-tertiary)",
                            padding: 4,
                          }}
                          title="Remove row"
                          aria-label="Remove row"
                        >
                          <svg
                            width="13"
                            height="13"
                            fill="none"
                            viewBox="0 0 24 24"
                          >
                            <path
                              d="M18 6L6 18M6 6l12 12"
                              stroke="currentColor"
                              strokeWidth="2"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* New-location notice */}
          {newLocations.length > 0 && (
            <div
              style={{
                display: "flex",
                gap: 10,
                background: AMBER_BG,
                border: "1px solid #fde68a",
                borderRadius: 10,
                padding: "12px 14px",
                marginBottom: 14,
              }}
            >
              <svg
                width="16"
                height="16"
                fill="none"
                viewBox="0 0 24 24"
                style={{ flexShrink: 0, marginTop: 1, color: "#d97706" }}
              >
                <path
                  d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
              <p
                style={{
                  fontSize: "0.8125rem",
                  color: "#92400e",
                  margin: 0,
                  lineHeight: 1.5,
                }}
              >
                <strong>New locations will be created:</strong>{" "}
                {newLocations.map((loc, i) => (
                  <span key={loc}>
                    <code
                      style={{
                        background: "#fef3c7",
                        padding: "1px 5px",
                        borderRadius: 4,
                        fontFamily: "var(--font-mono)",
                        fontSize: "0.75rem",
                      }}
                    >
                      {loc}
                    </code>
                    {i < newLocations.length - 1 ? " · " : ""}
                  </span>
                ))}
              </p>
            </div>
          )}

          {/* New-category warning */}
          {newCategories.length > 0 && (
            <div
              style={{
                display: "flex",
                gap: 10,
                background: AMBER_BG,
                border: "1px solid #fde68a",
                borderRadius: 10,
                padding: "12px 14px",
                marginBottom: 14,
              }}
            >
              <svg
                width="16"
                height="16"
                fill="none"
                viewBox="0 0 24 24"
                style={{ flexShrink: 0, marginTop: 1, color: "#d97706" }}
              >
                <path
                  d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                />
              </svg>
              <p
                style={{
                  fontSize: "0.8125rem",
                  color: "#92400e",
                  margin: 0,
                  lineHeight: 1.5,
                }}
              >
                <strong>New categories will be created:</strong>{" "}
                {newCategories.map((c, i) => (
                  <span key={c}>
                    <code
                      style={{
                        background: "#fef3c7",
                        padding: "1px 5px",
                        borderRadius: 4,
                        fontFamily: "var(--font-mono)",
                        fontSize: "0.75rem",
                      }}
                    >
                      {c}
                    </code>
                    {i < newCategories.length - 1 ? " · " : ""}
                  </span>
                ))}
              </p>
            </div>
          )}

          {showStockSource && (
            <div style={{ marginBottom: 14 }}>
              <OpeningStockSource
                shopId={shopId}
                mode={stockMode}
                onModeChange={(m) => {
                  setStockMode(m);
                  setImportProblem("");
                }}
                supplierId={stockSupplierId}
                onSupplierChange={(id) => {
                  setStockSupplierId(id);
                  setImportProblem("");
                }}
                isOnline={isOnline}
              />
            </div>
          )}
          {importProblem && (
            <p
              className="text-sm"
              role="alert"
              style={{ color: "var(--color-danger)", marginBottom: 10 }}
            >
              {importProblem}
            </p>
          )}

          {/* Actions */}
          <div
            style={{
              display: "flex",
              gap: 10,
              alignItems: "center",
              flexWrap: "wrap",
            }}
          >
            <button
              type="button"
              className="btn btn-primary"
              disabled={validRows.length === 0}
              onClick={startImport}
            >
              Import {validRows.length} product
              {validRows.length !== 1 ? "s" : ""}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onCancel}
            >
              Cancel
            </button>
            {errorCount > 0 && (
              <p className="text-xs" style={{ color: "var(--color-danger)" }}>
                {errorCount} row{errorCount !== 1 ? "s" : ""} with errors will
                be skipped — fix or remove them
              </p>
            )}
          </div>
        </>
      )}

      <ImportRestockModal
        isOpen={showRestockModal}
        restockRows={
          canSetPrices
            ? restockRows
            : restockRows.map((r) => ({ ...r, price: 0 }))
        }
        newCount={newRows.length}
        onClose={() => setShowRestockModal(false)}
        onConfirm={(options) => {
          setShowRestockModal(false);
          emitImport(validRows, options);
        }}
      />
    </div>
  );
}
