"use client";

import { useState, useEffect } from "react";
import { useMounted } from "@/hooks/useMounted";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  useAuthStore,
  selectShopId,
  selectPurchasingEnabled,
} from "@/stores/authStore";
import { useRecordReceivedPurchase } from "@/hooks/usePurchasing";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import {
  OpeningStockSource,
  type StockSourceMode,
} from "./_components/OpeningStockSource";
import {
  useCreateProduct,
  useProducts,
  useRestockProduct,
  useUpdateProduct,
} from "@/hooks/useProducts";
import { useRooms, useCreateRoom } from "@/hooks/useRooms";
import { useCanSetPrices } from "@/hooks/useCanSetPrices";
import { useCategories, useCreateCategory } from "@/hooks/useCategories";
import { resolveCategoryName } from "@/lib/products/category";
import { productSchema, variantSchema } from "@/lib/validations/domain";
import { friendlyError } from "@/lib/api/errors";
import { settlePriceUpdate } from "@/lib/products/priceUpdateOutcome";
import { createClient } from "@/lib/supabase/client";
import { generateSku } from "@/lib/sku";
import {
  costEntryProblem,
  parseOptionalCost,
  saveCostsIfUnknown,
  saveOpeningCosts,
  type OpeningCost,
} from "@/lib/inventory/openingCost";
import type { Product } from "@/types/app";
import { ProductLimitBanner } from "./_components/ProductLimitBanner";
import { VariantTable } from "./_components/VariantTable";
import type { VariantRow } from "./_components/VariantTable";
import { SimpleProductFields } from "./_components/SimpleProductFields";
import { ImportSheet } from "./_components/ImportSheet";
import type { ImportRow, ImportOptions } from "./_components/ImportSheet";
import {
  DuplicateProductModal,
  type DuplicateMatch,
} from "./_components/DuplicateProductModal";
import { ProductSuccessModal } from "./_components/ProductSuccessModal";
import { CustomerDisplayModal } from "@/components/shop/CustomerDisplayModal";
import { isUnlimited } from "@/lib/subscription/pricing";
import { useShopLimits } from "@/hooks/useShopLimits";

function newRow(): VariantRow {
  return {
    _key: crypto.randomUUID(),
    size: "",
    sku: "",
    quantity: 0,
    min_stock: 0,
    price: 0,
    cost: "",
  };
}

/** Select value meaning "create a new category" (same idea as "__new__" for locations). */
const NEW_CATEGORY = "__new__";

export default function NewProductPage() {
  const router = useRouter();
  const shopId = useAuthStore(selectShopId);
  const canSetPrices = useCanSetPrices();
  const { mutateAsync: createProduct, isPending: isCreatingProduct } =
    useCreateProduct();
  const { mutateAsync: restockProduct } = useRestockProduct();
  const { mutateAsync: updateProduct } = useUpdateProduct();
  const { data: existingProducts = [] } = useProducts(shopId);

  const categoriesRes = useCategories(shopId);
  const roomsRes = useRooms(shopId);
  const { mutateAsync: createRoom } = useCreateRoom(shopId);
  const { mutateAsync: createCategory } = useCreateCategory(shopId);
  const categories = categoriesRes.data ?? [];
  const rooms = roomsRes.data ?? [];
  const activeExistingProducts = existingProducts.filter((p) => !p.is_archived);

  const [error, setError] = useState("");
  const [tab, setTab] = useState<"single" | "import">("single");
  const [_importing, setImporting] = useState(false);
  const mounted = useMounted();

  // Duplicate detection & restock state
  const [duplicateProduct, setDuplicateProduct] = useState<Product | null>(
    null,
  );
  const [duplicateMatches, setDuplicateMatches] = useState<DuplicateMatch[]>(
    [],
  );
  const [newVariantsQueue, setNewVariantsQueue] = useState<VariantRow[]>([]);
  const [isDuplicateModalOpen, setIsDuplicateModalOpen] = useState(false);
  const [isRestockingDuplicate, setIsRestockingDuplicate] = useState(false);

  // Product limit check
  const [productCount, setProductCount] = useState<number | null>(null);

  useEffect(() => {
    if (!shopId) return;
    const supabase = createClient();
    supabase
      .from("products")
      .select("id", { count: "exact", head: true })
      .eq("shop_id", shopId)
      .eq("is_archived", false)
      .then((res) => setProductCount(res.count ?? 0));
  }, [shopId]);

  // The cap comes from the shop's billing owner (not the signed-in user's own plan).
  const { limits } = useShopLimits();
  const productLimit =
    limits && productCount !== null
      ? { max: limits.maxProductsPerShop, current: productCount }
      : null;

  const productLimitUnlimited = productLimit
    ? isUnlimited(productLimit.max)
    : true;
  const productAtLimit =
    !productLimitUnlimited && productLimit
      ? productLimit.current >= productLimit.max
      : false;
  const productNearLimit =
    !productLimitUnlimited && !productAtLimit && productLimit
      ? productLimit.current / productLimit.max >= 0.8
      : false;

  // ── Product-level fields ──
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [newCategoryName, setNewCategoryName] = useState("");
  const [roomId, setRoomId] = useState("");
  const [newRoomName, setNewRoomName] = useState("");

  // ── Simple (no-variant) fields ──
  const [sku, setSku] = useState("");
  const [size, setSize] = useState("");
  const [quantity, setQuantity] = useState(0);
  const [minStock, setMinStock] = useState(5);
  const [price, setPrice] = useState(0);
  // Optional cost price ("" = unknown, never zero). Owners only.
  const [costPrice, setCostPrice] = useState("");
  // Cost is owner-only (the database enforces it too).
  const canSetCost = useAuthStore((s) => s.role === "owner");
  const purchasingEnabled = useAuthStore(selectPurchasingEnabled);
  const { isOnline } = useOnlineStatus();
  const { mutateAsync: recordReceived } = useRecordReceivedPurchase(shopId);
  // "Already in my shop" (just count it) vs "I just bought it" (record a received purchase).
  const [stockMode, setStockMode] = useState<StockSourceMode>("have");
  const [stockSupplierId, setStockSupplierId] = useState("");
  // Ids made once per form, so a retry of the same purchase can never add stock twice.
  const [purchaseId, setPurchaseId] = useState(() => crypto.randomUUID());
  const [receiptId, setReceiptId] = useState(() => crypto.randomUUID());

  // ── Variant mode ──
  const [useVariants, setUseVariants] = useState(false);
  const [variants, setVariants] = useState<VariantRow[]>([newRow()]);

  // Success & customer display state
  const [successProduct, setSuccessProduct] = useState<{
    name: string;
    category: string;
    price: number;
    /** Highest variant price; shown as a range when it differs from price. */
    maxPrice?: number;
    quantity: number;
    sku: string;
    size?: string | null;
    roomName: string;
    variantCount?: number;
    variants?: Array<{
      id: string;
      size: string;
      sku?: string | null;
      quantity: number;
      price: number;
    }>;
  } | null>(null);
  const [isCustomerDisplayOpen, setIsCustomerDisplayOpen] = useState(false);

  function resetForm() {
    setName("");
    setSku("");
    setSize("");
    setQuantity(0);
    setMinStock(5);
    setPrice(0);
    setCostPrice("");
    setVariants([newRow()]);
    setStockMode("have");
    setPurchaseId(crypto.randomUUID());
    setReceiptId(crypto.randomUUID());
    setSuccessProduct(null);
    setIsCustomerDisplayOpen(false);
    setError("");
  }

  const effectiveRoomId = roomId || rooms[0]?.id || "";
  // "__new__" means the person is typing a category that does not exist yet (like a new location).
  // Until it is created, the typed name stands in as the category; a name that already exists
  // (ignoring case) resolves to the existing one so "tyres" never becomes a second "Tyres".
  const isNewCategory = category === NEW_CATEGORY;
  const {
    typed: typedCategory,
    existing: existingTypedCategory,
    name: resolvedNewCategory,
  } = resolveCategoryName(newCategoryName, categories);
  const effectiveCategory = isNewCategory
    ? resolvedNewCategory
    : category || categories[0]?.name || "";
  const isPending = isCreatingProduct || isRestockingDuplicate;
  const typedQuantity = useVariants
    ? variants.filter((v) => v.size.trim()).reduce((n, v) => n + v.quantity, 0)
    : quantity;
  const showStockSource = canSetCost && purchasingEnabled && typedQuantity > 0;
  const bought = showStockSource && stockMode === "bought";

  /** Step 2 of "I just bought it": one server call saves and receives the purchase atomically. */
  async function recordBoughtStock(
    roomId: string,
    lines: { productId: string; quantity: number; cost: number | null }[],
    ids: { purchaseId: string; receiptId: string; supplierId: string } = {
      purchaseId,
      receiptId,
      supplierId: stockSupplierId,
    },
  ): Promise<boolean> {
    try {
      await recordReceived({
        purchase: {
          id: ids.purchaseId,
          supplier_id: ids.supplierId,
          purchase_date: new Date().toISOString().slice(0, 10),
          location_id: roomId,
          notes: "Recorded from Add product",
        },
        items: lines
          .filter((l) => l.quantity > 0)
          .map((l) =>
            l.cost === null
              ? {
                  product_id: l.productId,
                  quantity: l.quantity,
                  cost_unknown: true,
                }
              : {
                  product_id: l.productId,
                  quantity: l.quantity,
                  unit_cost: l.cost,
                },
          ),
        receiptId: ids.receiptId,
      });
      return true;
    } catch {
      toast.error(
        "Product added with 0 stock, but the purchase was NOT recorded. Nothing was double counted.",
        {
          action: {
            label: "Retry",
            onClick: () =>
              void recordBoughtStock(roomId, lines, ids).then(
                (ok) => ok && toast.success("Purchase recorded."),
              ),
          },
        },
      );
      return false;
    }
  }

  async function handleImport(rows: ImportRow[], options: ImportOptions) {
    if (!shopId || !effectiveRoomId) return;
    setImporting(true);

    const bought = !!options.bought && canSetCost;
    const newRows = rows.filter((r) => !r.existing);
    const restockRows =
      options.mode === "restock" ? rows.filter((r) => r.existing) : [];

    // Auto-create any categories from the new rows that don't exist in this shop yet.
    const existingNames = categories.map((c) => c.name.toLowerCase());
    const newCatNames = [
      ...new Set(
        newRows
          .map((r) => r.category.trim())
          .filter((c) => c && !existingNames.includes(c.toLowerCase())),
      ),
    ];
    if (newCatNames.length > 0) {
      const supabase = createClient();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase.from("categories") as any).upsert(
        newCatNames.map((name) => ({
          shop_id: shopId,
          name,
          color: "#6194f8",
        })),
        { onConflict: "shop_id,name", ignoreDuplicates: true },
      );
    }

    // Auto-create any new locations from the sheet that don't exist in this shop yet.
    const roomByNameLower = new Map<string, string>(
      rooms.map((r) => [r.name.trim().toLowerCase(), r.id]),
    );
    const newLocNames = [
      ...new Set(
        rows
          .filter((r) => !r.room_id && r.location.trim() !== "")
          .map((r) => r.location.trim())
          .filter((loc) => !roomByNameLower.has(loc.toLowerCase())),
      ),
    ];
    for (const locName of newLocNames) {
      try {
        const createdRoom = await createRoom({ name: locName });
        roomByNameLower.set(locName.toLowerCase(), createdRoom.id);
      } catch {
        // Fallback if already created concurrently
      }
    }

    const resolveRowRoomId = (row: ImportRow): string => {
      if (row.room_id) return row.room_id;
      if (row.location.trim()) {
        const mapped = roomByNameLower.get(row.location.trim().toLowerCase());
        if (mapped) return mapped;
      }
      return effectiveRoomId;
    };

    // Price updates that were refused or failed after their restock went
    // through: reported separately, never counted as a failed restock.
    const priceFailures: string[] = [];

    const [createResults, restockResults] = await Promise.all([
      Promise.all(
        newRows.map(async (row) => {
          const finalSku = row.sku.trim() || generateSku(row.name, row.size);
          return createProduct({
            shopId,
            data: {
              room_id: resolveRowRoomId(row),
              name: row.name.trim(),
              sku: finalSku,
              category: row.category || effectiveCategory,
              // "I bought this": stock arrives through the purchase below, never twice.
              quantity: bought ? 0 : row.quantity,
              min_stock: row.min_stock,
              price: row.price,
              size: row.size.trim() || null,
            },
          });
        }),
      ),
      Promise.all(
        restockRows.map(async (row) => {
          const existing = row.existing!;
          const targetRoomId = resolveRowRoomId(row);
          let res: { status: string; error?: Error } = { status: "success" };
          if (row.quantity > 0 && !bought) {
            res = await restockProduct({
              shopId,
              productId: existing.id,
              quantityAdded: row.quantity,
              locationId: targetRoomId,
              reason: "restock",
            });
            if (res.status === "error") return res;
          }
          if (
            canSetPrices &&
            options.updatePrice &&
            row.price > 0 &&
            row.price !== existing.price
          ) {
            const priceRes = await settlePriceUpdate(() =>
              updateProduct({
                shopId,
                productId: existing.id,
                changes: { price: row.price },
              }),
            );
            if (!priceRes.ok) {
              priceFailures.push(`${existing.name}: ${priceRes.message}`);
            }
          }
          return res;
        }),
      ),
    ]);

    // ── Buying costs and the purchase (owner only) ──
    let costWarning = "";
    let purchaseNote = "";
    if (canSetCost) {
      const boughtLines: {
        productId: string;
        quantity: number;
        cost: number | null;
        roomId: string;
      }[] = [];
      let costFailed = 0;
      const saveCost = async (
        productId: string,
        roomId: string,
        row: ImportRow,
        onlyIfUnknown: boolean,
      ) => {
        const cost = parseOptionalCost(row.cost);
        if (cost === null) return;
        const items = [{ productId, cost }];
        const r = onlyIfUnknown
          ? await saveCostsIfUnknown(shopId, roomId, items)
          : await saveOpeningCosts(shopId, roomId, items);
        costFailed += r.failed;
      };
      let anyOffline = false;
      for (const [i, row] of newRows.entries()) {
        const res = createResults[i];
        if (res.status === "offline") anyOffline = true;
        if (res.status === "error" || !res.data) continue;
        if (bought && row.quantity > 0) {
          boughtLines.push({
            productId: res.data.id,
            quantity: row.quantity,
            cost: parseOptionalCost(row.cost),
            roomId: resolveRowRoomId(row),
          });
        } else if (res.status !== "offline") {
          await saveCost(res.data.id, resolveRowRoomId(row), row, false);
        }
      }
      for (const [i, row] of restockRows.entries()) {
        const res = restockResults[i];
        if (res.status === "error" || !row.existing) continue;
        if (bought && row.quantity > 0) {
          boughtLines.push({
            productId: row.existing.id,
            quantity: row.quantity,
            cost: parseOptionalCost(row.cost),
            roomId: resolveRowRoomId(row),
          });
        } else if (res.status !== "offline") {
          await saveCost(row.existing.id, resolveRowRoomId(row), row, true);
        }
      }
      if (costFailed > 0)
        costWarning = `${costFailed} buying cost${costFailed !== 1 ? "s were" : " was"} not saved. Add them from the product page.`;
      if (bought && boughtLines.length > 0) {
        if (anyOffline) {
          purchaseNote =
            "Some products were saved offline, so the purchase was NOT recorded. Record it from Purchases once online.";
        } else {
          const ids = {
            purchaseId: crypto.randomUUID(),
            receiptId: crypto.randomUUID(),
            supplierId: options.bought!.supplierId,
          };
          const ok = await recordBoughtStock(
            boughtLines[0].roomId,
            boughtLines.map(({ roomId: _r, ...l }) => l),
            ids,
          );
          purchaseNote = ok
            ? `Purchase recorded for ${boughtLines.length} product${boughtLines.length !== 1 ? "s" : ""} (stock, cost and what you owe the supplier).`
            : "The purchase was NOT recorded (see the message above).";
        }
      }
    }

    const createdCount = createResults.filter(
      (r) => r.status !== "error",
    ).length;
    const restockedCount = restockResults.filter(
      (r) => r.status !== "error",
    ).length;
    const allResults = [...createResults, ...restockResults];
    const firstFailure = allResults.find((r) => r.status === "error");

    setImporting(false);

    const parts: string[] = [];
    if (newRows.length > 0) {
      parts.push(
        `${createdCount} of ${newRows.length} new product${newRows.length !== 1 ? "s" : ""} added`,
      );
    }
    if (restockRows.length > 0) {
      parts.push(
        `${restockedCount} of ${restockRows.length} existing product${restockRows.length !== 1 ? "s" : ""} restocked`,
      );
    }
    if (priceFailures.length > 0) {
      parts.push(
        `${priceFailures.length} price update${priceFailures.length !== 1 ? "s" : ""} failed (stock was still added)`,
      );
    }
    if (purchaseNote) parts.push(purchaseNote);
    if (costWarning) parts.push(costWarning);
    const summary = parts.join(" · ") || "Nothing to import.";

    if (firstFailure?.status === "error") {
      toast.error(
        `${summary}. ${friendlyError(
          firstFailure.error,
          "Some products could not be saved.",
        )}`,
      );
    } else if (
      priceFailures.length > 0 ||
      costWarning ||
      purchaseNote.includes("NOT")
    ) {
      toast.warning(
        `${summary}${priceFailures[0] ? `. ${priceFailures[0]}` : ""}`,
      );
    } else {
      toast.success(`${summary}.`);
    }
    router.push("/inventory");
  }

  function addVariantRow() {
    setVariants((prev) => [...prev, newRow()]);
  }

  function removeVariantRow(key: string) {
    setVariants((prev) => prev.filter((r) => r._key !== key));
  }

  function updateVariantRow(
    key: string,
    patch: Partial<Omit<VariantRow, "_key">>,
  ) {
    setVariants((prev) =>
      prev.map((r) => (r._key === key ? { ...r, ...patch } : r)),
    );
  }

  // Restock handler for single product duplicate
  async function handleConfirmSingleRestock({
    updatePrice: shouldUpdatePrice,
  }: {
    updatePrice: boolean;
  }) {
    if (!shopId || !duplicateProduct) return;
    setIsRestockingDuplicate(true);
    let priceOutcome: Awaited<ReturnType<typeof settlePriceUpdate>> | null =
      null;
    try {
      if (quantity > 0) {
        const restockRes = await restockProduct({
          shopId,
          productId: duplicateProduct.id,
          quantityAdded: quantity,
          locationId: effectiveRoomId,
          reason: "restock",
        });
        if (restockRes.status === "error") {
          toast.error(
            friendlyError(restockRes.error, "Could not restock product."),
          );
          setIsRestockingDuplicate(false);
          return;
        }
      }

      if (
        canSetPrices &&
        shouldUpdatePrice &&
        price > 0 &&
        price !== duplicateProduct.price
      ) {
        priceOutcome = await settlePriceUpdate(() =>
          updateProduct({
            shopId,
            productId: duplicateProduct.id,
            changes: { price },
          }),
        );
      }

      if (canSetCost) {
        await costsForRestock(effectiveRoomId, [
          {
            productId: duplicateProduct.id,
            cost: parseOptionalCost(costPrice),
          },
        ]);
      }

      const restockedMsg = `Successfully restocked "${duplicateProduct.name}" (+${quantity} units). New stock: ${
        duplicateProduct.quantity + quantity
      }.`;
      if (priceOutcome && !priceOutcome.ok) {
        // The stock was added; only the price change failed. Say so.
        toast.warning(
          `${restockedMsg} The price was NOT updated: ${priceOutcome.message}`,
        );
      } else {
        toast.success(restockedMsg);
      }
      setIsDuplicateModalOpen(false);
      router.push("/inventory");
    } catch (err) {
      toast.error(friendlyError(err, "Failed to restock product."));
    } finally {
      setIsRestockingDuplicate(false);
    }
  }

  // Restock handler for variant mode duplicates
  async function handleConfirmVariantRestock() {
    if (!shopId || duplicateMatches.length === 0) return;
    setIsRestockingDuplicate(true);
    try {
      // Run restocks and new variant creations concurrently in parallel
      const results = await Promise.all([
        ...duplicateMatches
          .filter((m) => m.enteredQuantity > 0)
          .map(async (m) => {
            const r = await restockProduct({
              shopId,
              productId: m.existingProduct.id,
              quantityAdded: m.enteredQuantity,
              locationId: effectiveRoomId,
              reason: "restock",
            });
            return {
              kind: "restock" as const,
              id: m.existingProduct.id,
              cost: m.enteredCost ?? null,
              ok: r.status !== "error",
            };
          }),
        ...newVariantsQueue.map(async (v) => {
          const finalSku = v.sku.trim() || generateSku(name, v.size);
          const r = await createProduct({
            shopId,
            data: {
              room_id: effectiveRoomId,
              name: name.trim(),
              sku: finalSku,
              category: effectiveCategory,
              quantity: v.quantity,
              min_stock: v.min_stock,
              price: v.price,
              size: v.size.trim() || null,
            },
          });
          return {
            kind: "create" as const,
            id: r.status !== "error" ? r.data?.id : undefined,
            cost: parseOptionalCost(v.cost),
            ok: r.status !== "error",
          };
        }),
      ]);

      if (canSetCost) {
        // Existing sizes: only if no cost is known. Brand-new sizes: plain opening cost.
        await costsForRestock(
          effectiveRoomId,
          results
            .filter((r) => r.kind === "restock" && r.ok && r.id)
            .map((r) => ({ productId: r.id as string, cost: r.cost })),
        );
        await warnIfCostsNotSaved(
          effectiveRoomId,
          results
            .filter((r) => r.kind === "create" && r.ok && r.id)
            .map((r) => ({ productId: r.id as string, cost: r.cost })),
        );
      }

      toast.success(
        `Successfully restocked ${duplicateMatches.length} existing size(s)${
          newVariantsQueue.length > 0
            ? ` and added ${newVariantsQueue.length} new size(s)`
            : ""
        }.`,
      );
      setIsDuplicateModalOpen(false);
      router.push("/inventory");
    } catch (err) {
      toast.error(friendlyError(err, "Failed to process products."));
    } finally {
      setIsRestockingDuplicate(false);
    }
  }

  /** Saves typed cost prices; the product is already saved, so only warn on failure. */
  async function warnIfCostsNotSaved(roomId: string, items: OpeningCost[]) {
    if (!shopId || !items.some((i) => i.cost !== null)) return;
    const { failed } = await saveOpeningCosts(shopId, roomId, items);
    if (failed > 0) {
      toast.warning(
        "The product was saved, but its cost price was not (you may be offline). You can add the cost later.",
      );
    }
  }

  /** Duplicate restock: record a typed cost only where none is known; say what happened. */
  async function costsForRestock(roomId: string, items: OpeningCost[]) {
    if (!shopId || !items.some((i) => i.cost !== null)) return;
    const { saved, kept, failed } = await saveCostsIfUnknown(
      shopId,
      roomId,
      items,
    );
    if (failed > 0) {
      toast.warning(
        "The stock was added, but the cost price you entered was NOT saved. Add it from the product page.",
      );
    } else if (kept > 0) {
      toast.info(
        `${kept} product(s) already had a cost price, so the cost you typed was not applied (existing costs are never overwritten here).${saved > 0 ? ` ${saved} new cost(s) saved.` : ""}`,
      );
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!shopId || !effectiveCategory) return;

    if (canSetCost) {
      // A typed cost is never silently dropped: refuse an unusable one.
      const typed = useVariants
        ? variants.filter((v) => v.size.trim()).map((v) => v.cost)
        : [costPrice];
      for (const raw of typed) {
        const problem = costEntryProblem(raw);
        if (problem) {
          setError(problem);
          return;
        }
      }
    }

    if (bought) {
      if (!stockSupplierId) {
        setError(
          "Choose the supplier you bought this from, or pick “Already in my shop”.",
        );
        return;
      }
      if (!isOnline) {
        setError(
          "You are offline. Recording a purchase needs internet. Connect, or pick “Already in my shop”.",
        );
        return;
      }
    }

    // A brand-new category is created first, exactly like a new location below. The name is
    // already resolved to an existing category when it matches one ignoring case.
    if (isNewCategory) {
      if (!typedCategory) {
        setError("Please enter a name for the new category.");
        return;
      }
      if (!existingTypedCategory) {
        try {
          await createCategory({ name: typedCategory, color: "#6194f8" });
        } catch (err) {
          setError(friendlyError(err, "Failed to create the new category."));
          return;
        }
      }
      setCategory(effectiveCategory);
      setNewCategoryName("");
    }

    let targetRoomId = effectiveRoomId;
    if (roomId === "__new__") {
      const trimmedRoom = newRoomName.trim();
      if (!trimmedRoom) {
        setError("Please enter a name for the new location.");
        return;
      }
      const existingRoom = rooms.find(
        (r) => r.name.trim().toLowerCase() === trimmedRoom.toLowerCase(),
      );
      if (existingRoom) {
        targetRoomId = existingRoom.id;
        setRoomId(existingRoom.id);
        setNewRoomName("");
      } else {
        try {
          const created = await createRoom({ name: trimmedRoom });
          targetRoomId = created.id;
          setRoomId(created.id);
          setNewRoomName("");
        } catch (err) {
          setError(friendlyError(err, "Failed to create new location."));
          return;
        }
      }
    }

    if (!targetRoomId) return;

    if (useVariants) {
      const filled = variants.filter((v) => v.size.trim());
      if (filled.length === 0) {
        setError("Add at least one size variant.");
        return;
      }
      const sizes = filled.map((v) => v.size.trim().toLowerCase());
      if (new Set(sizes).size !== sizes.length) {
        setError("Duplicate sizes found — each size must be unique.");
        return;
      }
      for (const v of filled) {
        const vParsed = variantSchema.safeParse({
          size: v.size,
          sku: v.sku || undefined,
          price: v.price,
          quantity: v.quantity,
          min_stock: v.min_stock,
        });
        if (!vParsed.success) {
          setError(`Size "${v.size}": ${vParsed.error.issues[0].message}`);
          return;
        }
      }
    } else {
      const existingSkusInRoom = new Set(
        activeExistingProducts
          .filter((p) => (p.room_id || "") === targetRoomId)
          .map((p) => p.sku.trim().toLowerCase()),
      );
      const effectiveSku =
        sku.trim() ||
        generateSku(name, size, {
          category: effectiveCategory,
          existingSkus: existingSkusInRoom,
        });
      const pParsed = productSchema.safeParse({
        name,
        sku: effectiveSku,
        category: effectiveCategory,
        size,
        quantity,
        min_stock: minStock,
        price,
      });
      if (!pParsed.success) {
        setError(pParsed.error.issues[0].message);
        return;
      }
    }

    setError("");

    const existingSkusInRoom = new Set(
      activeExistingProducts
        .filter((p) => (p.room_id || "") === targetRoomId)
        .map((p) => p.sku.trim().toLowerCase()),
    );

    // ── Variant Mode Duplicate & Restock Check (scoped to targetRoomId) ──
    if (useVariants) {
      const filled = variants.filter((v) => v.size.trim());
      const cleanName = name.trim().toLowerCase();
      const matches: DuplicateMatch[] = [];
      const newItems: VariantRow[] = [];

      const allocatedSkus = new Set(existingSkusInRoom);

      for (const v of filled) {
        const vSize = v.size.trim().toLowerCase();
        const userEnteredSku = v.sku.trim();

        // Exact product match (same name + same size in this location) -> Restock candidate
        const exactExisting = activeExistingProducts.find((p) => {
          if ((p.room_id || "") !== targetRoomId) return false;
          const pName = p.name.trim().toLowerCase();
          const pSize = (p.size || "").trim().toLowerCase();
          return pName === cleanName && pSize === vSize;
        });

        if (exactExisting) {
          matches.push({
            existingProduct: exactExisting,
            enteredQuantity: v.quantity,
            enteredPrice: v.price,
            enteredCost: canSetCost ? parseOptionalCost(v.cost) : null,
            size: v.size,
            sku: userEnteredSku || exactExisting.sku,
          });
        } else {
          // If the user manually provided an SKU that conflicts with another product
          if (userEnteredSku) {
            const conflict = activeExistingProducts.find(
              (p) =>
                (p.room_id || "") === targetRoomId &&
                p.sku.trim().toLowerCase() === userEnteredSku.toLowerCase(),
            );
            if (conflict) {
              setError(
                `Size "${v.size}": SKU "${userEnteredSku}" is already used by "${conflict.name}". Please choose a unique SKU.`,
              );
              return;
            }
          }

          // Generate unique non-colliding SKU for this variant
          const finalSku =
            userEnteredSku ||
            generateSku(name, v.size, {
              category: effectiveCategory,
              existingSkus: allocatedSkus,
            });
          allocatedSkus.add(finalSku.toLowerCase());

          newItems.push({
            ...v,
            sku: finalSku,
          });
        }
      }

      // If existing sizes were detected in the same location, offer conversational restock!
      if (matches.length > 0) {
        setDuplicateMatches(matches);
        setNewVariantsQueue(newItems);
        setDuplicateProduct(null);
        setIsDuplicateModalOpen(true);
        return;
      }

      // All sizes are new in this location: save normally in parallel
      const roomObj = rooms.find((r) => r.id === targetRoomId);
      const roomName = roomObj?.name || newRoomName.trim() || "Main Floor";

      const createdItems: Product[] = [];
      const openingCosts: OpeningCost[] = [];
      const boughtLines: {
        productId: string;
        quantity: number;
        cost: number | null;
      }[] = [];
      let hasOffline = false;

      await Promise.all(
        newItems.map(async (v) => {
          const finalSku = v.sku;
          const result = await createProduct({
            shopId,
            data: {
              room_id: targetRoomId,
              name: name.trim(),
              sku: finalSku,
              category: effectiveCategory,
              quantity: bought ? 0 : v.quantity,
              min_stock: v.min_stock,
              price: v.price,
              size: v.size.trim() || null,
            },
          });

          if (result.status === "offline") hasOffline = true;
          if (result.status !== "error" && result.data) {
            createdItems.push(result.data);
            if (bought) {
              boughtLines.push({
                productId: result.data.id,
                quantity: v.quantity,
                cost: parseOptionalCost(v.cost),
              });
            } else if (canSetCost) {
              openingCosts.push({
                productId: result.data.id,
                cost: parseOptionalCost(v.cost),
              });
            }
          }
          return result;
        }),
      );
      await warnIfCostsNotSaved(targetRoomId, openingCosts);
      if (bought && boughtLines.length > 0) {
        if (hasOffline) {
          toast.error(
            "Products were saved offline, so the purchase was not recorded. Record it from Purchases once online.",
          );
        } else if (await recordBoughtStock(targetRoomId, boughtLines)) {
          toast.success(
            "Purchase recorded: stock, cost and what you owe the supplier are updated.",
          );
        }
      }

      const totalQuantity = newItems.reduce((sum, v) => sum + v.quantity, 0);
      const minPrice = Math.min(...newItems.map((v) => v.price));

      if (hasOffline) {
        toast.warning("Saved offline — will sync when reconnected.");
      } else {
        toast.success(
          `Successfully added ${createdItems.length} sizes as separate products.`,
        );
      }

      setSuccessProduct({
        name: name.trim(),
        category: effectiveCategory,
        price: minPrice,
        maxPrice: Math.max(...createdItems.map((c) => c.price), minPrice),
        quantity: totalQuantity,
        sku: createdItems[0]?.sku || "",
        roomName,
        variantCount: newItems.length,
        variants: createdItems.map((c) => ({
          id: c.id,
          size: c.size || "",
          sku: c.sku,
          quantity: c.quantity,
          price: c.price,
        })),
      });
      return;
    }

    // ── Single Product Mode Duplicate & Restock Check (scoped to targetRoomId) ──
    const cleanName = name.trim().toLowerCase();
    const cleanSize = size.trim().toLowerCase();
    const userEnteredSku = sku.trim();

    const effectiveSku =
      userEnteredSku ||
      generateSku(name, size, {
        category: effectiveCategory,
        existingSkus: existingSkusInRoom,
      });
    const cleanSku = effectiveSku.trim().toLowerCase();

    // 1. Exact product match: same name + same size in this location -> Restock
    const sameProductMatch = activeExistingProducts.find((p) => {
      if ((p.room_id || "") !== targetRoomId) return false;
      const pName = p.name.trim().toLowerCase();
      const pSize = (p.size || "").trim().toLowerCase();
      return pName === cleanName && pSize === cleanSize;
    });

    if (sameProductMatch) {
      setDuplicateProduct(sameProductMatch);
      setDuplicateMatches([]);
      setIsDuplicateModalOpen(true);
      return;
    }

    // 2. Check if an explicitly entered SKU conflicts with another product
    if (userEnteredSku) {
      const skuConflict = activeExistingProducts.find((p) => {
        if ((p.room_id || "") !== targetRoomId) return false;
        return p.sku.trim().toLowerCase() === userEnteredSku.toLowerCase();
      });

      if (skuConflict) {
        setError(
          `SKU "${userEnteredSku}" is already used by "${skuConflict.name}". Please choose a unique SKU.`,
        );
        return;
      }
    }

    // Single product creation
    const result = await createProduct({
      shopId,
      data: {
        room_id: targetRoomId,
        name: name.trim(),
        sku: effectiveSku,
        category: effectiveCategory,
        quantity: bought ? 0 : quantity,
        min_stock: minStock,
        price: price,
        size: size.trim() || null,
      },
    });

    if (result.status === "error") {
      // Check if error was due to duplicate SKU/name in this location that occurred concurrently
      const isDuplicate =
        /duplicate key|unique.*constraint|23505/i.test(
          result.error?.message || "",
        ) || (result.error as { code?: string })?.code === "23505";

      if (isDuplicate) {
        const supabase = createClient();
        const { data: foundList } = await supabase
          .from("products")
          .select("*")
          .eq("shop_id", shopId)
          .eq("room_id", targetRoomId)
          .eq("sku", effectiveSku)
          .eq("is_archived", false)
          .limit(1);

        const found = foundList?.[0] as Product | undefined;

        if (found) {
          if (found.name.trim().toLowerCase() === cleanName) {
            setDuplicateProduct(found);
            setDuplicateMatches([]);
            setIsDuplicateModalOpen(true);
            return;
          } else {
            setError(
              `SKU "${effectiveSku}" is already used by "${found.name}". Please choose a unique SKU.`,
            );
            return;
          }
        }
      }

      setError(
        friendlyError(
          result.error,
          "Failed to save product. Please try again.",
        ),
      );
      return;
    }

    const roomObj = rooms.find((r) => r.id === targetRoomId);
    const roomName = roomObj?.name || newRoomName.trim() || "Main Floor";

    if (bought && result.data) {
      if (result.status === "offline") {
        toast.error(
          "Product saved offline, so the purchase was not recorded. Record it from Purchases once online.",
        );
      } else if (
        await recordBoughtStock(targetRoomId, [
          {
            productId: result.data.id,
            quantity,
            cost: parseOptionalCost(costPrice),
          },
        ])
      ) {
        toast.success(
          "Purchase recorded: stock, cost and what you owe the supplier are updated.",
        );
      }
    } else if (canSetCost && result.data) {
      await warnIfCostsNotSaved(targetRoomId, [
        { productId: result.data.id, cost: parseOptionalCost(costPrice) },
      ]);
    }

    if (result.status === "offline") {
      toast.warning("Saved offline — will sync when reconnected.");
    } else {
      toast.success("Successfully added product.");
    }

    setSuccessProduct({
      name: name.trim(),
      category: effectiveCategory,
      price,
      quantity,
      size: size.trim() || null,
      sku: effectiveSku,
      roomName,
    });
  }

  return (
    <div className="w-full">
      <button
        type="button"
        onClick={() => router.back()}
        className="btn btn-ghost btn-sm mb-4 inline-flex items-center gap-1.5"
      >
        <svg width="14" height="14" fill="none" viewBox="0 0 24 24">
          <path
            d="M19 12H5m7 7l-7-7 7-7"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        Back
      </button>

      {/* Limit banners */}
      <ProductLimitBanner
        productLimit={productLimit}
        productAtLimit={productAtLimit}
        productNearLimit={productNearLimit}
      />

      {/* Tabs */}
      <div className="flex gap-1 mb-6 border-b border-[var(--color-surface-2)]">
        <button
          type="button"
          onClick={() => setTab("single")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            tab === "single"
              ? "border-[var(--color-brand-600)] text-[var(--color-brand-600)]"
              : "border-transparent text-[var(--color-ink-tertiary)] hover:text-[var(--color-ink-primary)]"
          }`}
        >
          Single product
        </button>
        <button
          type="button"
          onClick={() => setTab("import")}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            tab === "import"
              ? "border-[var(--color-brand-600)] text-[var(--color-brand-600)]"
              : "border-transparent text-[var(--color-ink-tertiary)] hover:text-[var(--color-ink-primary)]"
          }`}
        >
          Import / Bulk (Excel, CSV, XLSX)
        </button>
      </div>

      {tab === "import" ? (
        <ImportSheet
          defaultCategory={effectiveCategory}
          existingCategories={categories.map((c) => c.name)}
          rooms={rooms}
          existingProducts={activeExistingProducts}
          onImport={handleImport}
          onCancel={() => setTab("single")}
        />
      ) : (
        <div className="card p-4 sm:p-6 max-w-3xl">
          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Product info header */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium mb-1.5">
                  Product name{" "}
                  <span style={{ color: "var(--color-danger)" }}>*</span>
                </label>
                <input
                  className="input"
                  type="text"
                  placeholder="e.g. Michelin Pilot Sport 4"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </div>

              <div>
                <label className="block text-sm font-medium mb-1.5">
                  Category{" "}
                  <span style={{ color: "var(--color-danger)" }}>*</span>
                </label>
                <select
                  className="input"
                  value={category || effectiveCategory}
                  onChange={(e) => setCategory(e.target.value)}
                  required
                >
                  <option value="" disabled>
                    Select category
                  </option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                  <option value={NEW_CATEGORY}>+ Add new category…</option>
                </select>
                {isNewCategory && (
                  <input
                    className="input mt-2"
                    type="text"
                    placeholder="Enter new category name (e.g. Wipers)"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    maxLength={100}
                    autoFocus
                    required
                  />
                )}
              </div>

              <div>
                <label className="block text-sm font-medium mb-1.5">
                  Initial location{" "}
                  <span style={{ color: "var(--color-danger)" }}>*</span>
                </label>
                <select
                  className="input"
                  value={roomId || effectiveRoomId}
                  onChange={(e) => setRoomId(e.target.value)}
                  required
                >
                  <option value="" disabled>
                    Select location
                  </option>
                  {rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                  <option value="__new__">+ Add new location…</option>
                </select>
                {roomId === "__new__" && (
                  <input
                    className="input mt-2"
                    type="text"
                    placeholder="Enter new location name (e.g. Warehouse 2)"
                    value={newRoomName}
                    onChange={(e) => setNewRoomName(e.target.value)}
                    autoFocus
                    required
                  />
                )}
              </div>
            </div>

            {/* Mode toggle */}
            <div
              className="flex items-center justify-between p-3.5 rounded-xl border border-[var(--color-surface-2)]"
              style={{ background: "var(--color-surface-1)" }}
            >
              <div>
                <span className="text-sm font-medium block">
                  Multiple sizes / variants
                </span>
                <span
                  className="text-xs"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  Track different sizes (e.g. 175/70R13, 205/55R16) with their
                  own stock and prices
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={useVariants}
                onClick={() => setUseVariants((v) => !v)}
                className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                  useVariants
                    ? "bg-[var(--color-brand-600)]"
                    : "bg-[var(--color-surface-3)]"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                    useVariants ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {/* Mode-specific fields */}
            {useVariants ? (
              <VariantTable
                variants={variants}
                productName={name}
                category={effectiveCategory}
                existingSkus={activeExistingProducts.map((p) => p.sku)}
                canSetCost={canSetCost}
                onAddRow={addVariantRow}
                onRemoveRow={removeVariantRow}
                onUpdateRow={updateVariantRow}
              />
            ) : (
              <SimpleProductFields
                sku={sku}
                size={size}
                quantity={quantity}
                minStock={minStock}
                price={price}
                costPrice={costPrice}
                canSetCost={canSetCost}
                onCostPriceChange={setCostPrice}
                useVariants={useVariants}
                productName={name}
                category={effectiveCategory}
                existingSkus={activeExistingProducts.map((p) => p.sku)}
                onSkuChange={setSku}
                onSizeChange={setSize}
                onQuantityChange={setQuantity}
                onMinStockChange={setMinStock}
                onPriceChange={setPrice}
              />
            )}

            {showStockSource && (
              <OpeningStockSource
                shopId={shopId}
                mode={stockMode}
                onModeChange={setStockMode}
                supplierId={stockSupplierId}
                onSupplierChange={setStockSupplierId}
                isOnline={isOnline}
              />
            )}

            {error && (
              <div
                className="p-3 rounded-lg text-sm flex items-center gap-2 border"
                style={{
                  background: "rgba(239, 68, 68, 0.08)",
                  borderColor: "rgba(239, 68, 68, 0.25)",
                  color: "var(--color-danger, #ef4444)",
                }}
              >
                <svg
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  className="flex-shrink-0"
                >
                  <path
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span>{error}</span>
              </div>
            )}

            <div className="flex gap-3 pt-2">
              <button
                type="submit"
                className="btn btn-primary flex-1 sm:flex-none"
                disabled={
                  !mounted ||
                  isPending ||
                  productAtLimit ||
                  !name.trim() ||
                  !effectiveRoomId ||
                  !effectiveCategory
                }
              >
                {isPending ? "Saving…" : "Save product"}
              </button>
              <button
                type="button"
                onClick={() => router.back()}
                className="btn btn-secondary flex-1 sm:flex-none"
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Duplicate product detected modal — conversational restock flow */}
      <DuplicateProductModal
        isOpen={isDuplicateModalOpen}
        onClose={() => setIsDuplicateModalOpen(false)}
        existingProduct={duplicateProduct}
        enteredQuantity={quantity}
        enteredPrice={price}
        onConfirmRestock={handleConfirmSingleRestock}
        duplicateMatches={duplicateMatches}
        newVariantsCount={newVariantsQueue.length}
        onConfirmVariantRestock={handleConfirmVariantRestock}
        isSubmitting={isRestockingDuplicate}
      />

      {/* Product Success Modal (Instant actions: Show Customer, Sell in POS, Add Another) */}
      <ProductSuccessModal
        isOpen={!!successProduct && !isCustomerDisplayOpen}
        product={successProduct}
        onShowCustomer={() => setIsCustomerDisplayOpen(true)}
        onSellInPos={() => router.push("/pos")}
        onGoToInventory={() => router.push("/inventory")}
        onAddAnother={() => resetForm()}
      />

      {/* Customer Display Presentation Card */}
      {successProduct && (
        <CustomerDisplayModal
          isOpen={isCustomerDisplayOpen}
          item={{
            id: successProduct.sku,
            name: successProduct.name,
            sku: successProduct.sku,
            category: successProduct.category,
            price: successProduct.price,
            quantity: successProduct.quantity,
            size: successProduct.size,
            room_name: successProduct.roomName,
            variants: successProduct.variants,
          }}
          onClose={() => setIsCustomerDisplayOpen(false)}
          onAction={() => router.push("/pos")}
          actionLabel="Sell in POS"
        />
      )}
    </div>
  );
}
