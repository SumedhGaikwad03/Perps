import { DefaultMrr } from "../config";

/**
 * Calculates maintenance margin required for an open position: qty * markPrice * mrr.
 */
export function calculateMaintenanceMargin(
  qty: number,
  markPrice: number,
  mrr: number = DefaultMrr,
): number {
  return qty * markPrice * mrr;
}

/**
 * Calculates position equity: initialMargin + unrealizedPnl.
 */
export function calculateEquity(
  initialMargin: number,
  unrealizedPnl: number,
): number {
  return initialMargin + unrealizedPnl;
}
