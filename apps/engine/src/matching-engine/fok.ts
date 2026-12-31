import { clampZero, Decimal, safeDecimal, toDecimalOrZero } from "common";
import { adjustBalance, getBalance } from "../state/balances";
import { getUserOpenOrdersMap } from "../state/openOrders";
import { canonicalizePrice } from "../state/orderbooks";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents } from "../streams/publisher";
import { replyToBackend } from "../streams/replies";
import type { MatchingRunContext } from "./types";

// checks if crossing opposing levels have enough qty for FOK before touching balances or fills
export function hasSufficientFokLiquidity(
  ctx: MatchingRunContext,
  sortedPrices: string[],
  canCrossBook: boolean,
): boolean {
  if (!canCrossBook) return false;

  const { command, book, isBid, opposingSide, orderQty, orderPrice } = ctx;
  const { userId, marketId, orderType } = command;
  const opposingBook = isBid ? book.asks : book.bids;

  let availableQty = new Decimal(0);

  const takerOpenOrders = getUserOpenOrdersMap(userId);
  let takerSelfPrices: Set<string> | null = null;
  if (takerOpenOrders && takerOpenOrders.size > 0) {
    for (const openOrder of takerOpenOrders.values()) {
      if (openOrder.marketId !== marketId || openOrder.price == null) continue;
      const openSide = openOrder.orderSide || openOrder.side;
      if (openSide === opposingSide) {
        const canonical =
          canonicalizePrice(openOrder.price) ?? String(openOrder.price);
        if (!takerSelfPrices) takerSelfPrices = new Set<string>();
        takerSelfPrices.add(canonical);
      }
    }
  }

  for (const priceKey of sortedPrices) {
    const levelPrice = safeDecimal(priceKey);
    if (!levelPrice) continue;

    if (orderType === "LIMIT") {
      if (isBid && levelPrice.gt(orderPrice)) break;
      if (!isBid && levelPrice.lt(orderPrice)) break;
    }

    const level = opposingBook.get(priceKey);
    if (!level) continue;

    if (takerSelfPrices?.has(priceKey)) {
      // Skip our own resting orders because STP cancels them instead of filling.
      for (const restingOrder of level.orders) {
        if (restingOrder.userId === userId) continue;
        const restingRemainingQty = clampZero(
          toDecimalOrZero(restingOrder.qty).minus(
            toDecimalOrZero(restingOrder.filledQty),
          ),
        );
        if (restingRemainingQty.gt(0)) {
          availableQty = availableQty.plus(restingRemainingQty);
        }
      }
    } else {
      const levelQty = toDecimalOrZero(level.totalQty);
      if (levelQty.gt(0)) availableQty = availableQty.plus(levelQty);
    }

    if (availableQty.gte(orderQty)) {
      return true;
    }
  }

  return false;
}

export async function rejectFokOrder(ctx: MatchingRunContext): Promise<void> {
  const {
    command,
    expectedLockedMargin,
    loopbackId,
    externalDbEvents,
    dbEvents,
  } = ctx;
  const { userId } = command;

  // unlock only what we actually locked on entry (MARKET orders may have locked 0 or multi-level estimate)
  const balance = getBalance(userId);
  const lockedBalance = balance
    ? toDecimalOrZero(balance.locked_bal)
    : new Decimal(0);
  const marginToUnlock = command.reduceOnly
    ? new Decimal(0)
    : Decimal.min(expectedLockedMargin, lockedBalance);

  if (marginToUnlock.gt(0)) {
    adjustBalance(
      userId,
      { availDelta: marginToUnlock, lockedDelta: marginToUnlock.neg() },
      dbEvents,
    );
  }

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
