"use client";

import { useSyncExternalStore } from "react";

export type ReceiptPaperSize = "letter" | "80mm" | "58mm" | "50mm";

export interface ReceiptPaperOption {
  value: ReceiptPaperSize;
  label: string;
  shortLabel: string;
  pageWidth: string;
  pageMargin: string;
  previewMaxWidthClass: string;
  isThermal: boolean;
}

export const RECEIPT_PAPER_OPTIONS: ReadonlyArray<ReceiptPaperOption> = [
  {
    value: "letter",
    label: "US Letter",
    shortLabel: "Letter",
    pageWidth: "letter portrait",
    pageMargin: "0.4in 0.45in",
    previewMaxWidthClass: "w-full",
    isThermal: false,
  },
  {
    value: "80mm",
    label: "80mm Roll",
    shortLabel: "80mm",
    pageWidth: "80mm auto",
    pageMargin: "3mm",
    previewMaxWidthClass: "w-full max-w-[302px]",
    isThermal: true,
  },
  {
    value: "58mm",
    label: "58mm Roll",
    shortLabel: "58mm",
    pageWidth: "58mm auto",
    pageMargin: "2.5mm",
    previewMaxWidthClass: "w-full max-w-[219px]",
    isThermal: true,
  },
  {
    value: "50mm",
    label: "50mm Roll",
    shortLabel: "50mm",
    pageWidth: "50mm auto",
    pageMargin: "2mm",
    previewMaxWidthClass: "w-full max-w-[189px]",
    isThermal: true,
  },
];

const STORAGE_KEY = "autoshop_receipt_paper_size";
const DEFAULT_PAPER_SIZE: ReceiptPaperSize = "letter";

const VALID_SIZES = new Set<ReceiptPaperSize>([
  "letter",
  "80mm",
  "58mm",
  "50mm",
]);

let currentPaperSize: ReceiptPaperSize | null = null;
const listeners = new Set<() => void>();

function readStoredPaperSize(): ReceiptPaperSize {
  if (typeof window === "undefined") return DEFAULT_PAPER_SIZE;
  try {
    const raw = window.localStorage.getItem(
      STORAGE_KEY,
    ) as ReceiptPaperSize | null;
    if (raw && VALID_SIZES.has(raw)) return raw;
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return DEFAULT_PAPER_SIZE;
}

function getSnapshot(): ReceiptPaperSize {
  if (currentPaperSize === null) {
    currentPaperSize = readStoredPaperSize();
  }
  return currentPaperSize;
}

function getServerSnapshot(): ReceiptPaperSize {
  return DEFAULT_PAPER_SIZE;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const handleStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) {
      currentPaperSize = readStoredPaperSize();
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", handleStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", handleStorage);
    }
  };
}

export function setReceiptPaperSize(size: ReceiptPaperSize): void {
  currentPaperSize = size;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, size);
    } catch {
      // Ignore storage access errors
    }
  }
  listeners.forEach((l) => l());
}

export function getReceiptPaperOption(
  size: ReceiptPaperSize = DEFAULT_PAPER_SIZE,
): ReceiptPaperOption {
  return (
    RECEIPT_PAPER_OPTIONS.find((opt) => opt.value === size) ??
    RECEIPT_PAPER_OPTIONS[0]
  );
}

/** Synced paper size preference across POS and Sales History receipts. */
export function useReceiptPaperSize(): [
  ReceiptPaperSize,
  (size: ReceiptPaperSize) => void,
] {
  const size = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  return [size, setReceiptPaperSize];
}
