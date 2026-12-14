import Decimal from "decimal.js";
import {
  adjustBalance,
  getUserOpenOrdersMap,
  publishUserSnapshot,
} from "../state";
import { flushDbEvents } from "../streams/publisher";
import { replyToBackend } from "../streams/replies";
import { clampZero, toDecimalOrZero } from "../utils/decimal";
import type { MatchingRunContext } from "./types";

// Scans crossing opposing levels in price order, using level.totalQty in O(1) when no self-orders rest at that price.
export function hasSufficientFokLiquidity(
  ctx: MatchingRunContext,
  sortedPrices: string[],
  canCrossBook: boolean,
): boolean {
  if (!canCrossBook) return false;

  const { command, book, isBid, opposingSide, dQty, numPrice } = ctx;
  const { userId, marketId, orderType } = command;
  const opposingBook = isBid ? book.asks : book.bids;

  let dAvailableQty = new Decimal(0);

  const takerOpenOrders = getUserOpenOrdersMap(userId);
  let takerSelfPrices: Set<string> | null = null;
  if (takerOpenOrders && takerOpenOrders.size > 0) {
    for (const openOrder of takerOpenOrders.values()) {
      if (openOrder.marketId !== marketId || openOrder.price == null) continue;
      const openSide = openOrder.orderSide || openOrder.side;
      if (openSide === opposingSide) {
        if (!takerSelfPrices) takerSelfPrices = new Set<string>();
        takerSelfPrices.add(String(openOrder.price));
      }
    }
  }

  for (const priceKey of sortedPrices) {
    const levelPrice = Number(priceKey);

    if (orderType === "LIMIT") {
      if (isBid && levelPrice > numPrice) break;
      if (!isBid && levelPrice < numPrice) break;
    }

    const level = opposingBook.get(priceKey);
    if (!level) continue;

    if (takerSelfPrices?.has(priceKey)) {
      // Skip our own resting orders because STP cancels them instead of filling.
      for (const o of level.orders) {
        if (o.userId === userId) continue;
        const dRem = clampZero(
          toDecimalOrZero(o.qty).minus(toDecimalOrZero(o.filledQty)),
        );
        if (dRem.gt(0)) dAvailableQty = dAvailableQty.plus(dRem);
      }
    } else {
      const dLvlQty = toDecimalOrZero(level.totalQty);
      if (dLvlQty.gt(0)) dAvailableQty = dAvailableQty.plus(dLvlQty);
    }

    if (dAvailableQty.gte(dQty)) {
      return true;
    }
  }

  return false;
}

export async function rejectFokOrder(ctx: MatchingRunContext): Promise<void> {
  const { command, dQty, dPrice, dLeverage, loopbackId, externalDbEvents, dbEvents } =
    ctx;
  const { userId } = command;

  const dMarginToUnlock = command.reduceOnly
    ? new Decimal(0)
    : dQty.times(dPrice).dividedBy(dLeverage);

  adjustBalance(
    userId,
    { availDelta: dMarginToUnlock, lockedDelta: dMarginToUnlock.neg() },
    dbEvents,
  );

  await replyToBackend(
    loopbackId,
    "REJECTED",
    "",
    "THE_FOK_ORDER_IS_NOT_POSSIBLE_BRO_NOT_ENOUGH_QTY",
  );

  if (!externalDbEvents) {
    await flushDbEvents(dbEvents);
  }
  publishUserSnapshot(userId);
}
