import { Decimal, safeDecimal } from "common";

// snaps a numeric string/number to the nearest tickSize or stepSize increment using Decimal precision
export function snapToIncrement(
  value: string | number,
  increment: string | number,
): string {
  const dVal = safeDecimal(value);
  const dInc = safeDecimal(increment);
  if (!dVal) return String(value);
  if (!dInc || dInc.lte(0)) return dVal.toFixed();

  const precision = dInc.decimalPlaces();
  const snapped = dVal.dividedBy(dInc).round().times(dInc);
  return (snapped.isZero() ? new Decimal(0) : snapped).toFixed(precision);
}

export function snapToTick(
  price: string | number,
  tickSize: string | number,
): string {
  return snapToIncrement(price, tickSize);
}

export function snapToStep(
  qty: string | number,
  stepSize: string | number,
): string {
  return snapToIncrement(qty, stepSize);
}

// formats quantity with exact decimal precision from stepSize, eliminating float artifacts
export function formatQty(
  qty: string | number | undefined | null,
  stepSize?: string,
): string {
  const d = safeDecimal(qty);
  if (!d) return "0";
  const dStep = safeDecimal(stepSize);
  if (dStep?.gt(0)) {
    return d.toFixed(dStep.decimalPlaces());
  }
  return new Decimal(d.toFixed(8)).toString();
}

// formats price with exact decimal precision based on market tickSize
export function formatPrice(
  price: string | number | undefined | null,
  tickSize?: string,
): string {
  const d = safeDecimal(price);
  if (!d) return "0";
  const dTick = safeDecimal(tickSize);
  if (dTick?.gt(0)) {
    return d.toFixed(dTick.decimalPlaces());
  }
  return d.toFixed();
}

// normalizes decimal strings by trimming whitespace and extraneous trailing zeros
export function normalizeDecimal(val: string | number): string {
  const d = safeDecimal(typeof val === "string" ? val.trim() : val);
  return d ? d.toString() : String(val);
}

// shared signed funding percentage display across Header and MarketsPage
export function formatFundingRatePct(
  rawRate: string | number | undefined | null,
): string {
  const dRate = safeDecimal(rawRate);
  if (!dRate) return "+0.0000%";
  const pct = dRate.times(100);
  return `${pct.gte(0) ? "+" : ""}${pct.toFixed(4)}%`;
}
