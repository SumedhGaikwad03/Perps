import { Decimal, toDecimalOrZero } from "common";
import {
  pushPositionUpdatedEvent,
  updatePositionFills,
} from "../positions/position.service";
import { adjustBalance, getBalance } from "../state/balances";
import { getPosition } from "../state/positions";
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

  const lastFill = fills[fills.length - 1];
  if (lastFill) {
    book.lastTradedPrice = lastFill.price;
  }

  const takerSide: "LONG" | "SHORT" = isBid ? "LONG" : "SHORT";
  const makerSide: "LONG" | "SHORT" = isBid ? "SHORT" : "LONG";
  const affectedUsers = new Set<string>();

  for (const fill of fills) {
    const dFillQty = new Decimal(fill.qty);
    const dFillPrice = new Decimal(fill.price);
    const makerBal = getBalance(fill.makerUserId);
    const dMakerMarginToRelease = toDecimalOrZero(fill.makerMarginToRealase);

    if (makerBal && dMakerMarginToRelease.gt(0)) {
      adjustBalance(
        fill.makerUserId,
        { lockedDelta: dMakerMarginToRelease.neg() },
        dbEvents,
      );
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
    pushPositionUpdatedEvent(
      affectedUserId,
      marketId,
      getPosition(posKey),
      dbEvents,
    );
  }
}
