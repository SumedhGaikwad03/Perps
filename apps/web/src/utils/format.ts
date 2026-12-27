import { Decimal, safeDecimal } from "common/decimal";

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

// returns standard display decimal places (>= 2, or finer if market tickSize has > 2 decimals)
export function getTickDecimals(tickSize?: string): number {
  const dTick = safeDecimal(tickSize);
  if (dTick?.gt(0)) {
    return Math.max(2, Math.min(6, dTick.decimalPlaces()));
  }
  return 2;
}

// formats a USD figure with minus before '$' (e.g. -$19.54 instead of $-19.54)
export function formatUsd(
  value: string | number | undefined | null,
  minDecimals = 2,
  maxDecimals = 2,
): string {
  const dVal = safeDecimal(value);
  if (!dVal) return "$0.00";
  const roundedZero = Math.abs(dVal.toNumber()) < 0.5 * 10 ** -maxDecimals;
  if (roundedZero) {
    return `$${(0).toLocaleString(undefined, {
      minimumFractionDigits: minDecimals,
      maximumFractionDigits: maxDecimals,
    })}`;
  }
  const absFormatted = dVal
    .abs()
    .toNumber()
    .toLocaleString(undefined, {
      minimumFractionDigits: minDecimals,
      maximumFractionDigits: maxDecimals,
    });
  return dVal.isNeg() ? `-$${absFormatted}` : `$${absFormatted}`;
}

// formats signed USD deltas such as PnL or Perp/Mark basis (+$1.25 / -$0.79)
export function formatSignedUsd(
  value: string | number | undefined | null,
  decimals = 2,
): string {
  const dVal = safeDecimal(value);
  if (!dVal) return "+$0.00";
  const absVal = dVal.abs().toNumber();
  const isZero = absVal < 0.5 * 10 ** -decimals;
  const formatted = (isZero ? 0 : absVal).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  if (isZero || !dVal.isNeg()) {
    return `+$${formatted}`;
  }
  return `-$${formatted}`;
}

// resolves consistent live perp last price guarded against stale (>25% off-mark) ticks
export function resolveDisplayPerpPrice(params: {
  liveTradePrice?: string | null;
  orderbookLastPrice?: string | null;
  marketLastPrice?: string | null;
  markPrice?: string | null;
}): number {
  const dMark = safeDecimal(params.markPrice);
  const candidates = [
    params.liveTradePrice,
    params.orderbookLastPrice,
    params.marketLastPrice,
  ];
  for (const raw of candidates) {
    const dCandidate = safeDecimal(raw);
    if (!dCandidate?.gt(0)) continue;
    if (
      !dMark?.gt(0) ||
      dCandidate.minus(dMark).abs().dividedBy(dMark).lte("0.25")
    ) {
      return dCandidate.toNumber();
    }
  }
  return dMark?.gt(0) ? dMark.toNumber() : 0;
}
