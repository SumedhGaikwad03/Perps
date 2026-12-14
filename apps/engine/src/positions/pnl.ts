import Decimal from "decimal.js";
import { toDecimalOrZero } from "../utils/decimal";

// Calculates realized PnL for closed position quantity
// LONG:  (incomingPrice - existingPrice) * closedQty
// SHORT: (existingPrice - incomingPrice) * closedQty
export function calculateRealizedPnl(
  side: "LONG" | "SHORT",
  entryPrice: Decimal.Value,
  exitPrice: Decimal.Value,
  closedQty: Decimal.Value,
): Decimal {
  const dEntry = toDecimalOrZero(entryPrice);
  const dExit = toDecimalOrZero(exitPrice);
  const dQty = toDecimalOrZero(closedQty);
  return side === "LONG"
    ? dExit.minus(dEntry).times(dQty)
    : dEntry.minus(dExit).times(dQty);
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
  const dEntry = toDecimalOrZero(entryPrice);
  const dMark = toDecimalOrZero(markPrice);
  const dQty = toDecimalOrZero(qty);
  return side === "LONG"
    ? dMark.minus(dEntry).times(dQty)
    : dEntry.minus(dMark).times(dQty);
}

