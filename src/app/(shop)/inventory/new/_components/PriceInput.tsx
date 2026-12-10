"use client";

import { NumInput } from "./NumInput";
import { useCanSetPrices } from "@/hooks/useCanSetPrices";

export const STAFF_PRICE_NOTE =
  "Only owners set prices. The product is saved at KES 0 until the owner prices it.";

interface Props {
  value: number;
  onChange: (v: number) => void;
}

/**
 * Price field of the new-product forms. Owners and platform admins get the
 * normal input; staff get a disabled, empty field (nothing they could type is
 * ever submitted: useCreateProduct stores staff products at price 0).
 */
export function PriceInput({ value, onChange }: Props) {
  const canPrice = useCanSetPrices();
  if (canPrice) return <NumInput value={value} onChange={onChange} />;
  return (
    <input
      className="input"
      type="text"
      disabled
      readOnly
      value=""
      placeholder="Set by owner"
      title={STAFF_PRICE_NOTE}
      aria-label="Price (set by owner)"
    />
  );
}
