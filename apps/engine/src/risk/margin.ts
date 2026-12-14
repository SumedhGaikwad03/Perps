import Decimal from "decimal.js";
import { DefaultMrr } from "../config";
import { toDecimalOrZero } from "../utils/decimal";

/**
 * Calculates maintenance margin required for an open position: qty * markPrice * mrr.
 */
export function calculateMaintenanceMargin(
  qty: Decimal.Value,
  markPrice: Decimal.Value,
  mrr: Decimal.Value = DefaultMrr,
): Decimal {
  return toDecimalOrZero(qty)
    .times(toDecimalOrZero(markPrice))
    .times(toDecimalOrZero(mrr));
}

/**
 * Calculates position equity: initialMargin + unrealizedPnl.
 */
export function calculateEquity(
  initialMargin: Decimal.Value,
  unrealizedPnl: Decimal.Value,
): Decimal {
  return toDecimalOrZero(initialMargin).plus(toDecimalOrZero(unrealizedPnl));
}
