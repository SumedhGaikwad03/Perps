import { type Decimal, toDecimalOrZero } from "common";

// Calculates realized PnL for closed position quantity
// LONG:  (incomingPrice - existingPrice) * closedQty
// SHORT: (existingPrice - incomingPrice) * closedQty
export function calculateRealizedPnl(
  side: "LONG" | "SHORT",
  entryPrice: Decimal.Value,
  exitPrice: Decimal.Value,
  closedQty: Decimal.Value,
): Decimal {
  const parsedEntryPrice = toDecimalOrZero(entryPrice);
  const parsedExitPrice = toDecimalOrZero(exitPrice);
  const parsedClosedQty = toDecimalOrZero(closedQty);
  return side === "LONG"
    ? parsedExitPrice.minus(parsedEntryPrice).times(parsedClosedQty)
    : parsedEntryPrice.minus(parsedExitPrice).times(parsedClosedQty);
}

// Calculates unrealized PnL for active position quantity against mark price
// LONG:  (markPrice - entryPrice) * qty
// SHORT: (entryPrice - markPrice) * qty
export function calculateUnrealizedPnl(
  side: "LONG" | "SHORT",
  entryPrice: Decimal.Value,
  markPrice: Decimal.Value,
  qty: Decimal.Value,
): Decimal {
  const parsedEntryPrice = toDecimalOrZero(entryPrice);
  const parsedMarkPrice = toDecimalOrZero(markPrice);
  const parsedQty = toDecimalOrZero(qty);
  return side === "LONG"
    ? parsedMarkPrice.minus(parsedEntryPrice).times(parsedQty)
    : parsedEntryPrice.minus(parsedMarkPrice).times(parsedQty);
}
