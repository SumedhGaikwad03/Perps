import Decimal from "decimal.js";

export { Decimal };

// Parses numeric input into a finite Decimal, returning null on empty or malformed values.
export function safeDecimal(
  value: Decimal.Value | null | undefined,
): Decimal | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

export function toDecimalOrZero(
  value: Decimal.Value | null | undefined,
): Decimal {
  return safeDecimal(value) ?? new Decimal(0);
}

export function clampZero(value: Decimal): Decimal {
  return value.gt(0) ? value : new Decimal(0);
}
