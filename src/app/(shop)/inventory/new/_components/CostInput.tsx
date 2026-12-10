"use client";

interface Props {
  value: string;
  onChange: (v: string) => void;
  "aria-label"?: string;
}

/**
 * Optional cost price. Kept as text so "empty" stays distinguishable from 0:
 * leaving it blank means the cost is unknown, which is allowed.
 */
export function CostInput({ value, onChange, ...rest }: Props) {
  return (
    <input
      className="input"
      type="number"
      inputMode="decimal"
      min={0}
      step="any"
      value={value}
      placeholder="Optional"
      aria-label={rest["aria-label"] ?? "Cost price (optional)"}
      onFocus={(e) => e.target.select()}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
