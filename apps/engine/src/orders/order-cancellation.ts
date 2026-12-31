import { Decimal, clampZero, toDecimalOrZero, type toEngine } from "common";
import { redisPubChannels, type UserOrderCancelledPayload } from "common";
import { unlockRestingOrderMargin } from "../state/balances";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import {
  deleteMirroredOpenOrder,
  getUserOpenOrder,
  getUserOpenOrdersMap,
} from "../state/openOrders";
import {
  canonicalizePrice,
  deleteBookPriceLevel,
  getOrderBook,
} from "../state/orderbooks";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents, publishChannelMessage } from "../streams/publisher";
import { rejectAndAck, replyAndAck } from "../streams/replies";
import type {
  DbEventEntry,
  EngineAckClient,
  OpenOrder,
  OrderBook,
} from "../types";

// cancels a resting limit order using O(1) lookup via userOpenOrders instead of scanning the book
export async function handleCancelOrder(
  command: Extract<toEngine, { messageType: "CANCEL_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const { userId, marketId, orderId, side } = command;

  const book = getOrderBook(marketId);
  if (!book) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "MARKET_DOES_NOT_EXISTS_BRO",
    );
    return;
  }

  if (side !== "BID" && side !== "ASK") {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "THE PROVIDED SIDE IS NOT VAILD VRO ",
      " ",
    );
    return;
  }

  const indexedOrder = getUserOpenOrder(userId, orderId);
  const indexedSide = indexedOrder?.orderSide || indexedOrder?.side;
  if (
    !indexedOrder ||
    indexedOrder.marketId !== marketId ||
    indexedOrder.price == null ||
    (indexedSide && indexedSide !== side)
  ) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "THE_ORDER_WAS_NOT_FOUND_OR_FILLED",
    );
    return;
  }

  const sideBook = side === "BID" ? book.bids : book.asks;
  const priceKey =
    canonicalizePrice(indexedOrder.price) ?? String(indexedOrder.price);
  const level = sideBook.get(priceKey);
  const idx = level
    ? level.orders.findIndex(
        (o: OpenOrder) =>
          o.originalOrderId === orderId && o.userId === userId,
      )
    : -1;

  if (!level || idx === -1) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "THE_ORDER_WAS_NOT_FOUND_OR_FILLED",
    );
    return;
  }

  const [foundOrder] = level.orders.splice(idx, 1);
  if (!foundOrder) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "THE_ORDER_WAS_NOT_FOUND_OR_FILLED",
    );
    return;
  }

  const unexecutedQty = clampZero(
    toDecimalOrZero(foundOrder.qty).minus(toDecimalOrZero(foundOrder.filledQty)),
  );
  const unfilledQty = unexecutedQty.toString();

  level.totalQty = clampZero(
    toDecimalOrZero(level.totalQty).minus(unexecutedQty),
  ).toString();
  if (level.orders.length === 0) {
    deleteBookPriceLevel(book, side === "BID" ? "BID" : "ASK", priceKey);
  }

  deleteMirroredOpenOrder(userId, orderId);

  const dbEvents: DbEventEntry[] = [];
  unlockRestingOrderMargin(foundOrder, userId, dbEvents);
  dbEvents.push({
    eventType: "ORDER_CANCELLED",
    payload: {
      orderId,
      userId,
      marketId,
      status: "CANCELLED",
    },
  });
  await flushDbEvents(dbEvents);

  mirrorOrderBookDepth(marketId);

  const cancelledMsg: UserOrderCancelledPayload = {
    eventType: "ORDER_CANCELLED",
    orderId,
    marketId,
    status: "CANCELLED",
  };
  publishChannelMessage(
    redisPubChannels.user(userId),
    JSON.stringify(cancelledMsg),
    "order cancellation",
  );

  publishUserSnapshot(userId);

  await replyAndAck(clientRead, streamEntryId, loopbackId, "SUCCESS", {
    orderId,
    marketId,
    status: "CANCELLED",
    unfilledQty,
  });
}

// removes all resting orders for a user in this market in O(userOrders) instead of scanning the full book
export function purgeUserOrderFromBook(
  userId: string,
  marketId: string,
  book: OrderBook,
): Decimal {
  const userOrders = getUserOpenOrdersMap(userId);
  if (!userOrders || userOrders.size === 0) return new Decimal(0);

  const targetLevels = new Map<
    string,
    { sideBook: OrderBook["bids"]; levelSide: "BID" | "ASK"; priceKey: string }
  >();
  for (const entry of userOrders.values()) {
    if (entry.marketId !== marketId || entry.price == null) continue;
    const entrySide = entry.orderSide || entry.side;
    if (entrySide !== "BID" && entrySide !== "ASK") continue;
    const sideBook = entrySide === "BID" ? book.bids : book.asks;

    const priceKey = canonicalizePrice(entry.price) ?? String(entry.price);
    const dedupeKey = `${entrySide}:${priceKey}`;
    if (!targetLevels.has(dedupeKey)) {
      targetLevels.set(dedupeKey, { sideBook, levelSide: entrySide, priceKey });
    }
  }

  if (targetLevels.size === 0) return new Decimal(0);

  let collectedCollateral = new Decimal(0);
  const ordersToDelete: string[] = [];

  for (const { sideBook, levelSide, priceKey } of targetLevels.values()) {
    const level = sideBook.get(priceKey);
    if (!level) continue;

    let removedQty = new Decimal(0);
    const remainingOrders: OpenOrder[] = [];

    for (const restingOrder of level.orders) {
      if (restingOrder.userId === userId) {
        collectedCollateral = collectedCollateral.plus(
          toDecimalOrZero(restingOrder.lockedMargin),
        );
        ordersToDelete.push(restingOrder.originalOrderId);
        removedQty = removedQty.plus(
          clampZero(
            toDecimalOrZero(restingOrder.qty).minus(
              toDecimalOrZero(restingOrder.filledQty),
            ),
          ),
        );
      } else {
        remainingOrders.push(restingOrder);
      }
    }

    if (remainingOrders.length === 0) {
      deleteBookPriceLevel(book, levelSide, priceKey);
    } else {
      level.orders = remainingOrders;
      level.totalQty = clampZero(
        toDecimalOrZero(level.totalQty).minus(removedQty),
      ).toString();
    }
  }

  if (ordersToDelete.length > 0) {
    for (const orderId of ordersToDelete) {
      deleteMirroredOpenOrder(userId, orderId);
    }
    mirrorOrderBookDepth(marketId);
  }

  return collectedCollateral;
}
