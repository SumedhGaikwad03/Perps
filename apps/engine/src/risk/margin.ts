import { type Decimal, toDecimalOrZero } from "common";
import { DefaultMrr } from "../config";

// calculates minimum margin needed to keep a position alive: qty * markPrice * mrr
export function calculateMaintenanceMargin(
  qty: Decimal.Value,
  markPrice: Decimal.Value,
  mrr: Decimal.Value = DefaultMrr,
): Decimal {
  return toDecimalOrZero(qty)
    .times(toDecimalOrZero(markPrice))
    .times(toDecimalOrZero(mrr));
}

// calculates position equity right now: initialMargin + unrealizedPnl
export function calculateEquity(
  initialMargin: Decimal.Value,
  unrealizedPnl: Decimal.Value,
): Decimal {
  return toDecimalOrZero(initialMargin).plus(toDecimalOrZero(unrealizedPnl));
}
