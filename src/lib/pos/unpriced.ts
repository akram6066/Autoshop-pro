/**
 * KES 0 products. Staff may create a product without knowing its price; it is
 * stored at 0 until an owner prices it. A line at 0 must never be sold by
 * accident: the POS marks it and asks for a deliberate decision first.
 * Sale prices themselves stay unrestricted (staff may sell above or below the
 * catalog price); this only concerns lines whose price is 0.
 */
export function isUnpriced(price: number | null | undefined): boolean {
  return !(typeof price === "number" && Number.isFinite(price) && price > 0);
}

export interface PricedLine {
  cartKey: string;
  unit_price: number;
  quantity: number;
  product: { name: string };
  variantSize?: string;
}

/** Cart lines that would be charged at 0. */
export function unpricedLines<T extends PricedLine>(items: T[]): T[] {
  return items.filter((i) => isUnpriced(i.unit_price));
}
