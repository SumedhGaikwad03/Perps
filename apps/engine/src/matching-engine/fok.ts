import Decimal from "decimal.js";
import {
  getOrCreateBalance,
  getUserOpenOrdersMap,
  publishUserSnapshot,
  setBalance,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";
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

  const bal = getOrCreateBalance(userId);
  const dMarginToUnlock = command.reduceOnly
    ? new Decimal(0)
    : dQty.times(dPrice).dividedBy(dLeverage);

  const newAvail = toDecimalOrZero(bal.available_bal)
    .plus(dMarginToUnlock)
    .toString();
  const newLocked = clampZero(
    toDecimalOrZero(bal.locked_bal).minus(dMarginToUnlock),
  ).toString();

  setBalance(userId, {
    available_bal: newAvail,
    locked_bal: newLocked,
  });

  dbEvents.push({
    eventType: "WALLET_UPDATE",
    payload: {
      userId,
      amountAvail: newAvail,
      amountLocked: newLocked,
    },
  });

  if (loopbackId) {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: "",
      error: "THE_FOK_ORDER_IS_NOT_POSSIBLE_BRO_NOT_ENOUGH_QTY",
    });
  }

  if (!externalDbEvents) {
    await flushDbEvents(dbEvents);
  }
  publishUserSnapshot(userId);
}
