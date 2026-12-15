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
  const dNotional = safeDecimal(notionalUsd);
  if (
    traderUserId === INSURANCE_FUND_USER_ID ||
    !dNotional ||
    dNotional.lte(0)
  ) {
    return { fee: new Decimal(0), events: [] };
  }

  const bal = getBalance(traderUserId);
  if (!bal) return { fee: new Decimal(0), events: [] };

  const dAvail = toDecimalOrZero(bal.available_bal);
  const dRawFee = dNotional.times(DEFAULT_TRADE_FEE_RATE);
  const dActualFee = Decimal.min(dAvail, dRawFee);

  if (dActualFee.lte(0)) return { fee: new Decimal(0), events: [] };

  const events: DbEventEntry[] = [];
  adjustBalance(traderUserId, { availDelta: dActualFee.neg() }, events);
  events.push(...creditInsuranceFund(dActualFee));

  return {
    fee: dActualFee,
    events,
  };
}
