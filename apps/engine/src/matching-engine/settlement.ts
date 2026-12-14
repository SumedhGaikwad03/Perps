import Decimal from "decimal.js";
import { computeLiquidationPrice, updatePositionFills } from "../positions";
import { getBalance, getPosition, setBalance } from "../state";
import { clampZero, toDecimalOrZero } from "../utils/decimal";
import { collectTradeFee } from "./fees";
import type { MatchedFill, MatchingRunContext } from "./types";

// Updates lastTradedPrice, maker locked margin, taker/maker positions, maker fees, and synced POSITION_UPDATED events.
export function settleMatchedFills(
  ctx: MatchingRunContext,
  fills: MatchedFill[],
): void {
  if (fills.length === 0) return;

  const { command, book, isBid, dLeverage, dbEvents, snapshotUsers } = ctx;
  const { userId, marketId } = command;

  book.lastTradedPrice = parseFloat(fills[fills.length - 1]!.price);

  const takerSide: "LONG" | "SHORT" = isBid ? "LONG" : "SHORT";
  const makerSide: "LONG" | "SHORT" = isBid ? "SHORT" : "LONG";
  const affectedUsers = new Set<string>();

  for (const fill of fills) {
    const dFillQty = new Decimal(fill.qty);
    const dFillPrice = new Decimal(fill.price);
    const makerBal = getBalance(fill.makerUserId);
    const dMakerMarginToRelease = toDecimalOrZero(fill.makerMarginToRealase);

    if (makerBal && dMakerMarginToRelease.gt(0)) {
      const updatedLockedBalance = clampZero(
        toDecimalOrZero(makerBal.locked_bal).minus(dMakerMarginToRelease),
      ).toString();

      setBalance(fill.makerUserId, {
        available_bal: makerBal.available_bal,
        locked_bal: updatedLockedBalance,
      });

      dbEvents.push({
        eventType: "WALLET_UPDATE",
        payload: {
          userId: fill.makerUserId,
          amountAvail: makerBal.available_bal,
          amountLocked: updatedLockedBalance,
        },
      });
    }

    updatePositionFills(
      userId,
      marketId,
      book.baseToken,
      takerSide,
      fill.qty,
      fill.price,
      dLeverage.toString(),
      dbEvents,
    );

    updatePositionFills(
      fill.makerUserId,
      marketId,
      book.baseToken,
      makerSide,
      fill.qty,
      fill.price,
      fill.makerUserLeverage,
      dbEvents,
    );

    // Charge maker fee after fill position updates so realized PnL covers closing fees.
    const makerFeeResult = collectTradeFee(
      fill.makerUserId,
      dFillQty.times(dFillPrice),
    );
    fill.makerFee = makerFeeResult.fee.toString();
    dbEvents.push(...makerFeeResult.events);

    affectedUsers.add(userId);
    affectedUsers.add(fill.makerUserId);
    snapshotUsers.add(fill.makerUserId);
  }

  for (const affectedUserId of affectedUsers) {
    const posKey = `${affectedUserId}:${marketId}`;
    const currentPosition = getPosition(posKey);

    const liqPriceStr = currentPosition
      ? computeLiquidationPrice(
          currentPosition.side,
          currentPosition.entryPrice,
          currentPosition.leverage,
        )
      : null;

    const payload = currentPosition
      ? {
          userId: affectedUserId,
          marketId,
          size:
            currentPosition.side === "LONG"
              ? currentPosition.qty
              : `-${currentPosition.qty}`,
          entryPrice: currentPosition.entryPrice,
          leverage: Number(currentPosition.leverage),
          liquidationPrice: liqPriceStr,
        }
      : {
          userId: affectedUserId,
          marketId,
          size: "0",
          entryPrice: "0",
          leverage: 0,
          liquidationPrice: null,
        };

    dbEvents.push({
      eventType: "POSITION_UPDATED",
      payload,
    });
  }
}
