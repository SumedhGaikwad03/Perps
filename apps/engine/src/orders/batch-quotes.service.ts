import type { toEngine } from "common";
import type { DbEventEntry } from "../types";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import {
  getOrderBook,
  getOrCreateBalance,
  setBalance,
  mirrorOrderBookDepth,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";
import { executeMatchingFunction } from "../matching-engine";
import { validateOrderParams } from "./order-validation";
import { cancelOrderInMemory } from "./order-cancellation";

// handles atomic cancel + multi-quote placement in one engine turn so market makers dont choke the queue bro
export async function handleBatchQuotes(
  command: Extract<toEngine, { messageType: "BATCH_QUOTES" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: { xAck: (key: string, group: string, id: string) => Promise<any> },
): Promise<void> {
  const { userId, marketId, cancels, orders } = command;
  const book = getOrderBook(marketId);

  if (!book) {
    if (loopbackId) {
      await publisher.xAdd("to-backend", "*", {
        loopbackId,
        status: "REJECTED",
        data: "",
        error: "MARKET_NOT_FOUND_BRO",
      });
    }
    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
    return;
  }

  const dbEvents: DbEventEntry[] = [];
  let cancelledCount = 0;

  // 1. cancel displaced resting orders in ram first so their locked margin frees up before placing new quotes
  for (const c of cancels) {
    const res = cancelOrderInMemory(book, userId, marketId, c.orderId, c.side);
    if (res.cancelled) {
      cancelledCount++;
      dbEvents.push(...res.events);
    }
  }

  const placedOrders: Array<{
    orderId: string;
    side: "BID" | "ASK";
    price: string;
    qty: string;
    status: string;
  }> = [];

  const rejectedOrders: Array<{
    orderId: string;
    side: "BID" | "ASK";
    price: string;
    qty: string;
    error: string;
  }> = [];

  // 2. validate, lock margin, and place/match each quote using the shared dbEvents batch bro
  for (const q of orders) {
    const createCmd: Extract<toEngine, { messageType: "CREATE_ORDER" }> = {
      messageType: "CREATE_ORDER",
      orderId: q.orderId,
      marketId,
      userId,
      side: q.side,
      qty: q.qty,
      price: q.price,
      orderType: "LIMIT",
      leverage: q.leverage,
      timeInForce: "GTC",
      reduceOnly: false,
    };

    const numQty = parseFloat(q.qty);
    const numPrice = parseFloat(q.price);
    const userLeverage = parseFloat(q.leverage || "10");

    const paramCheck = validateOrderParams(createCmd, book, numQty, numPrice, userLeverage);
    if (!paramCheck.isValid) {
      rejectedOrders.push({
        orderId: q.orderId,
        side: q.side,
        price: q.price,
        qty: q.qty,
        error: paramCheck.error || "INVALID_QUOTE",
      });
      continue;
    }

    const bal = getOrCreateBalance(userId);
    const avail = parseFloat(bal.available_bal);
    const reqMargin = (numQty * numPrice) / userLeverage;

    if (avail < reqMargin) {
      rejectedOrders.push({
        orderId: q.orderId,
        side: q.side,
        price: q.price,
        qty: q.qty,
        error: "INSUFFICIENT_BALANCE_BRO",
      });
      continue;
    }

    // lock margin in ram before executing match so each quote sees accurate available balance
    setBalance(userId, {
      available_bal: (avail - reqMargin).toString(),
      locked_bal: (parseFloat(bal.locked_bal) + reqMargin).toString(),
    });

    // pass loopbackId (non-empty) so crossing quotes still collect taker fees, and pass dbEvents to skip per-quote flush
    const matchRes = await executeMatchingFunction(createCmd, loopbackId, dbEvents);

    placedOrders.push({
      orderId: q.orderId,
      side: q.side,
      price: q.price,
      qty: q.qty,
      status: typeof matchRes === "object" && matchRes ? matchRes.status : "OPEN",
    });
  }

  // 3. mirror depth once & flush all cancels + fills + orders + wallets in one redis multi() round-trip bro
  mirrorOrderBookDepth(marketId);
  await flushDbEvents(dbEvents);

  if (loopbackId) {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "SUCCESS",
      data: JSON.stringify({
        marketId,
        cancelledCount,
        placedOrders,
        rejectedOrders,
      }),
      error: " ",
    });
  }

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
}
