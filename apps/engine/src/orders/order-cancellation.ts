import Decimal from "decimal.js";
import { redisPubChannels, type UserOrderCancelledPayload, type toEngine } from "common";
import type { DbEventEntry, OpenOrder, OrderBook } from "../types";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import {
  DeleteMirrordOpenOrder,
  getOrderBook,
  getOrCreateBalance,
  getUserOpenOrder,
  getUserOpenOrdersMap,
  mirrorOrderBookDepth,
  publishUserSnapshot,
  setBalance,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";

async function rejectCancel(
  clientRead: { xAck: (key: string, group: string, id: string) => Promise<any> },
  streamEntryId: string,
  loopbackId: string,
  error: string,
  data = "",
): Promise<void> {
  await publisher.xAdd("to-backend", "*", {
    loopbackId,
    status: "REJECTED",
    data,
    error,
  });
  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
}

// Cancels a resting limit order using O(1) lookup via userOpenOrders instead of scanning the book
export async function handleCancelOrder(
  command: Extract<toEngine, { messageType: "CANCEL_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: { xAck: (key: string, group: string, id: string) => Promise<any> },
): Promise<void> {
  const { userId, marketId, orderId, side } = command;

  const book = getOrderBook(marketId);
  if (!book) {
    await rejectCancel(clientRead, streamEntryId, loopbackId, "MARKET_DOES_NOT_EXISTS_BRO");
    return;
  }

  if (side !== "BID" && side !== "ASK") {
    await rejectCancel(clientRead, streamEntryId, loopbackId, "THE PROVIDED SIDE IS NOT VAILD VRO ", " ");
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
    await rejectCancel(clientRead, streamEntryId, loopbackId, "THE_ORDER_WAS_NOT_FOUND_OR_FILLED");
    return;
  }

  const sideBook = side === "BID" ? book.bids : book.asks;
  const priceKey = String(indexedOrder.price);
  const level = sideBook.get(priceKey);
  const idx = level
    ? level.orders.findIndex((o: OpenOrder) => o.originalOrderId === orderId && o.userId === userId)
    : -1;

  if (!level || idx === -1) {
    await rejectCancel(clientRead, streamEntryId, loopbackId, "THE_ORDER_WAS_NOT_FOUND_OR_FILLED");
    return;
  }

  const foundOrder = level.orders.splice(idx, 1)[0]!;
  const unexecutedQty = Math.max(
    0,
    parseFloat(foundOrder.qty) - parseFloat(foundOrder.filledQty || "0"),
  );
  const unfilledQty = unexecutedQty.toString();

  // Keep price level quantity exact with Decimal so cancelled levels leave zero dust
  level.totalQty = Decimal.max(
    0,
    new Decimal(level.totalQty || "0").minus(unexecutedQty),
  ).toString();
  if (level.orders.length === 0) {
    sideBook.delete(priceKey);
  }

  DeleteMirrordOpenOrder(userId, orderId);

  const userBalance = getOrCreateBalance(userId);
  const remainingMargin = foundOrder.reduceOnly
    ? 0
    : (unexecutedQty * parseFloat(priceKey)) / parseFloat(foundOrder.leverage || "1");
  const marginToUnlock = Math.min(remainingMargin, parseFloat(userBalance.locked_bal || "0"));
  const newAvailBal = (parseFloat(userBalance.available_bal) + marginToUnlock).toString();
  const newLockedBal = Math.max(0, parseFloat(userBalance.locked_bal) - marginToUnlock).toString();

  setBalance(userId, {
    available_bal: newAvailBal,
    locked_bal: newLockedBal,
  });

  const dbEvents: DbEventEntry[] = [
    {
      eventType: "WALLET_UPDATE",
      payload: {
        userId,
        amountAvail: newAvailBal,
        amountLocked: newLockedBal,
      },
    },
    {
      eventType: "ORDER_CANCELLED",
      payload: {
        orderId,
        userId,
        marketId,
        status: "CANCELLED",
      },
    },
  ];
  await flushDbEvents(dbEvents);

  mirrorOrderBookDepth(marketId);

  const cancelledMsg: UserOrderCancelledPayload = {
    eventType: "ORDER_CANCELLED",
    orderId,
    marketId,
    status: "CANCELLED",
  };
  publisher
    .publish(redisPubChannels.user(userId), JSON.stringify(cancelledMsg))
    .catch((err) => console.error("Error publishing order cancellation:", err));

  publishUserSnapshot(userId);

  await publisher.xAdd("to-backend", "*", {
    loopbackId,
    status: "SUCCESS",
    data: JSON.stringify({
      orderId,
      marketId,
      status: "CANCELLED",
      unfilledQty,
    }),
    error: "",
  });

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
}

// Removes all resting orders for a user in this market in O(userOrders) instead of scanning the full book
export function purgeUserOrderFromBook(
  userId: string,
  marketId: string,
  book: OrderBook,
): number {
  const userOrders = getUserOpenOrdersMap(userId);
  if (!userOrders || userOrders.size === 0) return 0;

  const targetLevels = new Map<string, { sideBook: OrderBook["bids"]; priceKey: string }>();
  for (const entry of userOrders.values()) {
    if (entry.marketId !== marketId || entry.price == null) continue;
    const entrySide = entry.orderSide || entry.side;
    const sideBook =
      entrySide === "BID" ? book.bids : entrySide === "ASK" ? book.asks : null;
    if (!sideBook) continue;

    const priceKey = String(entry.price);
    const dedupeKey = `${entrySide}:${priceKey}`;
    if (!targetLevels.has(dedupeKey)) {
      targetLevels.set(dedupeKey, { sideBook, priceKey });
    }
  }

  if (targetLevels.size === 0) return 0;

  let collectedCollateral = 0;
  const ordersToDelete: string[] = [];

  for (const { sideBook, priceKey } of targetLevels.values()) {
    const level = sideBook.get(priceKey);
    if (!level) continue;

    // Single pass per touched level: collect margin, record orderIds, sum removed qty, keep other traders
    let dRemovedQty = new Decimal(0);
    const remainingOrders: OpenOrder[] = [];

    for (const o of level.orders) {
      if (o.userId === userId) {
        collectedCollateral += parseFloat(o.lockedMargin || "0");
        ordersToDelete.push(o.originalOrderId);
        dRemovedQty = dRemovedQty.plus(
          Decimal.max(0, new Decimal(o.qty).minus(o.filledQty || "0")),
        );
      } else {
        remainingOrders.push(o);
      }
    }

    if (remainingOrders.length === 0) {
      sideBook.delete(priceKey);
    } else {
      level.orders = remainingOrders;
      level.totalQty = Decimal.max(
        0,
        new Decimal(level.totalQty || "0").minus(dRemovedQty),
      ).toString();
    }
  }

  if (ordersToDelete.length > 0) {
    for (const id of ordersToDelete) {
      DeleteMirrordOpenOrder(userId, id);
    }
    mirrorOrderBookDepth(marketId);
  }

  return collectedCollateral;
}
