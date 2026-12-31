import {
  Decimal,
  INSURANCE_FUND_USER_ID,
  safeDecimal,
  toDecimalOrZero,
} from "common";
import { DEFAULT_TRADE_FEE_RATE } from "../config";
import { creditInsuranceFund } from "../risk/insurance";
import { adjustBalance, getBalance } from "../state/balances";
import type { DbEventEntry } from "../types";

// Shared fee helper so both maker and taker fees clamp to available_bal without going negative.
export function collectTradeFee(
  traderUserId: string,
  notionalUsd: Decimal.Value,
): { fee: Decimal; events: DbEventEntry[] } {
  const notionalDecimal = safeDecimal(notionalUsd);
  if (
    traderUserId === INSURANCE_FUND_USER_ID ||
    !notionalDecimal ||
    notionalDecimal.lte(0)
  ) {
    return { fee: new Decimal(0), events: [] };
  }

  const traderBalance = getBalance(traderUserId);
  if (!traderBalance) return { fee: new Decimal(0), events: [] };

  const availableBalance = toDecimalOrZero(traderBalance.available_bal);
  const rawFee = notionalDecimal.times(DEFAULT_TRADE_FEE_RATE);
  const actualFee = Decimal.min(availableBalance, rawFee);

  if (actualFee.lte(0)) return { fee: new Decimal(0), events: [] };

  const events: DbEventEntry[] = [];
  adjustBalance(traderUserId, { availDelta: actualFee.neg() }, events);
  events.push(...creditInsuranceFund(actualFee));

  return {
    fee: actualFee,
    events,
  };
}
