import Decimal from "decimal.js";
import { DEFAULT_TRADE_FEE_RATE, INSURANCE_FUND_USER_ID } from "../config";
import { creditInsuranceFund } from "../risk";
import { getBalance, setBalance } from "../state";
import type { DbEventEntry } from "../types";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";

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

  const updatedAvail = dAvail.minus(dActualFee).toString();
  setBalance(traderUserId, {
    available_bal: updatedAvail,
    locked_bal: bal.locked_bal,
  });

  return {
    fee: dActualFee,
    events: [
      {
        eventType: "WALLET_UPDATE",
        payload: {
          userId: traderUserId,
          amountAvail: updatedAvail,
          amountLocked: bal.locked_bal,
        },
      },
      ...creditInsuranceFund(dActualFee),
    ],
  };
}
