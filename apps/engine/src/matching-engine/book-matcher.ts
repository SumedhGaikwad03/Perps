import {
  Decimal,
  redisPubChannels,
  safeDecimal,
  type UserOrderCancelledPayload,
  type UserOrderUpdatePayload,
} from "common";
import { unlockRestingOrderMargin } from "../state/balances";
import { deleteMirroredOpenOrder, MirrorOpenOrder } from "../state/openOrders";
import { deleteBookPriceLevel } from "../state/orderbooks";
import { publishChannelMessage } from "../streams/publisher";
import type { MatchedFill, MatchingRunContext } from "./types";

// Matches taker quantity against crossing opposing levels with Cancel-Maker STP.
export function matchAgainstBook(
  ctx: MatchingRunContext,
  sortedPrices: string[],
  canCrossBook: boolean,
): { fills: MatchedFill[]; remainingQty: Decimal } {
  const { command, book, isBid, opposingSide, orderQty, orderPrice, dbEvents } =
    ctx;
  const { userId, marketId, orderType } = command;
  const opposingBook = isBid ? book.asks : book.bids;

  const fills: MatchedFill[] = [];
  let remainingQty = orderQty;

  if (!canCrossBook) {
    return { fills, remainingQty };
  }

  // Snapshot sortedPrices because deleteBookPriceLevel splices empty keys from the cached ladder.
  for (const priceKey of [...sortedPrices]) {
    if (remainingQty.lte(0)) break;

    const levelPrice = safeDecimal(priceKey);
    if (!levelPrice) continue;
    if (orderType === "LIMIT") {
      if (isBid && levelPrice.gt(orderPrice)) break;
      if (!isBid && levelPrice.lt(orderPrice)) break;
    }

    const priceLevel = opposingBook.get(priceKey);
    if (!priceLevel) continue;

    while (priceLevel.orders.length > 0 && remainingQty.gt(0)) {
      const restingOrder = priceLevel.orders[0];
      if (!restingOrder) break;
      const restingOrderQty = new Decimal(restingOrder.qty);
      const restingFilledQty = new Decimal(restingOrder.filledQty || "0");
      const restingRemainingQty = Decimal.max(
        0,
        restingOrderQty.minus(restingFilledQty),
      );

      // Self-Trade Prevention (Cancel-Maker): never let an account trade against its own resting order.
      if (restingOrder.userId === userId) {
        priceLevel.orders.shift();
        priceLevel.totalQty = Decimal.max(
          0,
          new Decimal(priceLevel.totalQty).minus(restingRemainingQty),
        ).toString();

        unlockRestingOrderMargin(restingOrder, userId, dbEvents);

        deleteMirroredOpenOrder(userId, restingOrder.originalOrderId);
        dbEvents.push({
          eventType: "ORDER_CANCELLED",
          payload: {
            orderId: restingOrder.originalOrderId,
            userId,
            marketId,
            status: "CANCELLED",
          },
        });
        const cancelledMsg: UserOrderCancelledPayload = {
          eventType: "ORDER_CANCELLED",
          orderId: restingOrder.originalOrderId,
          marketId,
          status: "CANCELLED",
        };
        publishChannelMessage(
          redisPubChannels.user(userId),
          JSON.stringify(cancelledMsg),
          "STP cancelled order",
        );

        if (priceLevel.orders.length === 0) {
          deleteBookPriceLevel(book, opposingSide, priceKey);
        }
        continue;
      }

      const matchQty = Decimal.min(remainingQty, restingRemainingQty);
      if (matchQty.lte(0)) break;

      const makerRemainingMargin = new Decimal(
        restingOrder.lockedMargin || "0",
      );
      const makerMarginToRelease = restingRemainingQty.gt(0)
        ? Decimal.min(
            makerRemainingMargin,
            matchQty.dividedBy(restingRemainingQty).times(makerRemainingMargin),
          )
        : new Decimal(0);

      fills.push({
        price: priceKey,
        qty: matchQty.toString(),
        makerOrderId: restingOrder.originalOrderId,
        makerUserId: restingOrder.userId,
        makerUserLeverage: restingOrder.leverage || "1",
        makerMarginToRealase: makerMarginToRelease.toString(),
        takerSide: command.side,
      });

      const updatedRestingFilledQty = restingFilledQty.plus(matchQty);
      restingOrder.filledQty = updatedRestingFilledQty.toString();
      restingOrder.lockedMargin = Decimal.max(
        0,
        makerRemainingMargin.minus(makerMarginToRelease),
      ).toString();

      remainingQty = remainingQty.minus(matchQty);
      priceLevel.totalQty = Decimal.max(
        0,
        new Decimal(priceLevel.totalQty).minus(matchQty),
      ).toString();

      const isMakerFullyFilled = updatedRestingFilledQty.gte(restingOrderQty);
      const makerUpdateMsg: UserOrderUpdatePayload = {
        eventType: "ORDER_UPDATE",
        orderId: restingOrder.originalOrderId,
        status: isMakerFullyFilled ? "FILLED" : "PARTIALLY_FILLED",
        executeQty: restingOrder.filledQty,
        remaningQty: Decimal.max(
          0,
          restingOrderQty.minus(updatedRestingFilledQty),
        ).toString(),
      };
      publishChannelMessage(
        redisPubChannels.user(restingOrder.userId),
        JSON.stringify(makerUpdateMsg),
        "maker order update",
      );

      if (isMakerFullyFilled) {
        priceLevel.orders.shift();
        deleteMirroredOpenOrder(
          restingOrder.userId,
          restingOrder.originalOrderId,
        );
      } else {
        MirrorOpenOrder({
          orderId: restingOrder.originalOrderId,
          userId: restingOrder.userId,
          marketId,
          orderType: "LIMIT",
          orderSide: isBid ? "ASK" : "BID",
          price: priceKey,
          qty: restingOrder.qty,
          filledQty: restingOrder.filledQty,
          leverage: restingOrder.leverage,
          status: "PARTIALLY_FILLED",
          lockedMargin: restingOrder.lockedMargin,
          reduceOnly: restingOrder.reduceOnly,
          createdAt: Date.now(),
        });
      }

      if (priceLevel.orders.length === 0) {
        deleteBookPriceLevel(book, opposingSide, priceKey);
      }
    }
  }

  return { fills, remainingQty };
}
