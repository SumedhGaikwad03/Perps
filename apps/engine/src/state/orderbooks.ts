import type {
  MirroredOpenOrder,
  MirroredOpenOrderInput,
  OrderBook,
  PriceLevel,
} from "../types";
import { DEFAULT_BASE_TOKEN_MAP } from "../config";
import {
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  redisPubChannels,
  type DepthSnapshotPayload,
} from "common";
import { publisher } from "../streams/publisher";
import { getMarkPrice, getPredictedFundingRate } from "./prices";

// Master register that keeps all the order books in the engine
const orderBooks = new Map<string, OrderBook>();

// in-memory index of resting open orders per userId so USER_SNAPSHOT builds in O(1) from RAM bro
const userOpenOrders = new Map<string, Map<string, MirroredOpenOrder>>();

// Base token market map: Maps base token ("BTC", "ETH", "SOL") to marketIds
const baseTokenToMarkets = new Map<string, string[]>(
  Object.entries(DEFAULT_BASE_TOKEN_MAP),
);


// debounce timers per market so rapid bot quote bursts dont re-sort and stringify the book 14x in 1ms bro
const pendingDepthTimers = new Map<string, ReturnType<typeof setTimeout>>();

// this is now time to write the function that mirrors the orderbook in the engine 
// this function also piggy banks the the funding rate on the current engine snapshot here 

export function mirrorOrderBookDepth(marketId: string, depth = 50): void {
  if (!publisher.isOpen) return;

  // if a publish is already scheduled within 25ms, let it pick up the latest book state bro
  if (pendingDepthTimers.has(marketId)) return;

  // the aim for this is to cap the update for ui for 25 ms so we dont spam this  block of code here 
  const timer = setTimeout(() => {
    pendingDepthTimers.delete(marketId);
    publishDepthSnapshot(marketId, depth);
  }, 25);

  // this moment the timer has already started we just store it in a map for later retrival 
  pendingDepthTimers.set(marketId, timer);

} 

function lowerBoundPrice(
  sorted: string[],
  target: number,
  descending: boolean,
): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midNum = parseFloat(sorted[mid]!);
    if (descending ? midNum > target : midNum < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function insertSortedPrice(
  sorted: string[],
  priceKey: string,
  descending: boolean,
): void {
  const target = parseFloat(priceKey);
  const idx = lowerBoundPrice(sorted, target, descending);
  for (
    let i = idx;
    i < sorted.length && parseFloat(sorted[i]!) === target;
    i++
  ) {
    if (sorted[i] === priceKey) return;
  }
  sorted.splice(idx, 0, priceKey);
}

function removeSortedPrice(
  sorted: string[],
  priceKey: string,
  descending: boolean,
): void {
  const target = parseFloat(priceKey);
  const idx = lowerBoundPrice(sorted, target, descending);
  for (
    let i = idx;
    i < sorted.length && parseFloat(sorted[i]!) === target;
    i++
  ) {
    if (sorted[i] === priceKey) {
      sorted.splice(i, 1);
      return;
    }
  }
  const fallbackIdx = sorted.indexOf(priceKey);
  if (fallbackIdx !== -1) {
    sorted.splice(fallbackIdx, 1);
  }
}

function sortBookKeys(
  sideMap: Map<string, PriceLevel>,
  descending: boolean,
): string[] {
  return Array.from(sideMap.keys()).sort((a, b) =>
    descending ? parseFloat(b) - parseFloat(a) : parseFloat(a) - parseFloat(b),
  );
}

// returns cached sorted price keys (bids desc, asks asc), building lazily on first access bro
export function getSortedBookPrices(
  book: OrderBook,
  side: "BID" | "ASK",
): string[] {
  if (side === "BID") {
    if (!book.sortedBids) {
      book.sortedBids = sortBookKeys(book.bids, true);
    }
    return book.sortedBids;
  }
  if (!book.sortedAsks) {
    book.sortedAsks = sortBookKeys(book.asks, false);
  }
  return book.sortedAsks;
}

export function getOrCreateBookPriceLevel(
  book: OrderBook,
  side: "BID" | "ASK",
  priceKey: string,
): PriceLevel {
  const isBid = side === "BID";
  const sideMap = isBid ? book.bids : book.asks;
  const existing = sideMap.get(priceKey);
  if (existing) return existing;

  const level: PriceLevel = { orders: [], totalQty: "0" };
  sideMap.set(priceKey, level);

  // keep the cached price ladder sorted when a new level opens bro
  const sorted = isBid ? book.sortedBids : book.sortedAsks;
  if (sorted) {
    insertSortedPrice(sorted, priceKey, isBid);
  }
  return level;
}

export function deleteBookPriceLevel(
  book: OrderBook,
  side: "BID" | "ASK",
  priceKey: string,
): boolean {
  const isBid = side === "BID";
  const sideMap = isBid ? book.bids : book.asks;
  const deleted = sideMap.delete(priceKey);
  if (!deleted) return false;

  // remove the empty level from the cached ladder so matching never inspects dead levels bro
  const sorted = isBid ? book.sortedBids : book.sortedAsks;
  if (sorted) {
    removeSortedPrice(sorted, priceKey, isBid);
  }
  return true;
}

function publishDepthSnapshot(marketId: string, depth = 50): void {
  if (!publisher.isOpen) return;
  const book = orderBooks.get(marketId);
  if (!book) return;

  // prune any empty or sub-dust levels so stale 0.000 rows never leak into the UI depth ladder bro
  for (const [price, level] of book.bids.entries()) {
    if (level.orders.length === 0 || parseFloat(level.totalQty) <= 1e-12) {
      deleteBookPriceLevel(book, "BID", price);
    }
  }

  for (const [price, level] of book.asks.entries()) {
    if (level.orders.length === 0 || parseFloat(level.totalQty) <= 1e-12) {
      deleteBookPriceLevel(book, "ASK", price);
    }
  }

  // walk only the top `depth` levels from the cached sorted price list instead of re-sorting the whole book bro
  const bids: [string, string][] = [];
  for (const price of getSortedBookPrices(book, "BID")) {
    const level = book.bids.get(price);
    if (!level || parseFloat(level.totalQty) <= 1e-12) continue;
    bids.push([price, level.totalQty]);
    if (bids.length >= depth) break;
  }

  const asks: [string, string][] = [];
  for (const price of getSortedBookPrices(book, "ASK")) {
    const level = book.asks.get(price);
    if (!level || parseFloat(level.totalQty) <= 1e-12) continue;
    asks.push([price, level.totalQty]);
    if (asks.length >= depth) break;
  }

  // stringify once instead of 4 times so we dont burn cpu duplicating the same json string bro
  // this is the order book snapshot now that we publish 
  const depthPayload: DepthSnapshotPayload = {
    marketId,
    symbol: book.symbol,
    lastTradedPrice: book.lastTradedPrice.toString(),
    markPrice: getMarkPrice(book.baseToken) || book.lastTradedPrice.toString(),
    fundingRate: getPredictedFundingRate(marketId) ?? "0",
    bids,
    asks,
    timestamp: Date.now(),
  };
  const payload = JSON.stringify(depthPayload);

  // fire all 4 depth updates together in one redis multi() batch
  // this is used to publish all of this updates all at once 
  const tx = publisher.multi();
  tx.hSet(redisHashKeys.marketDepth(marketId), REDIS_HASH_DATA_FIELD, payload);
  tx.hSet(redisHashKeys.marketDepth(book.symbol), REDIS_HASH_DATA_FIELD, payload);
  tx.publish(redisPubChannels.depth(marketId), payload);
  tx.publish(redisPubChannels.depth(book.symbol), payload);
  tx.exec().catch((error) => {
    console.error("There was an error in mirroring depth snapshot:", error);
  });
}

// Retrieves the OrderBook for a specific marketId. Returns undefined if not found.
// Returns the direct OrderBook reference to preserve existing bids/asks Map operations.
export function getOrderBook(marketId: string): OrderBook | undefined {
  return orderBooks.get(marketId);
}

// Registers an OrderBook for a given marketId.
export function setOrderBook(marketId: string, book: OrderBook): void {
  orderBooks.set(marketId, book);
}

// Checks whether an OrderBook exists for a marketId.
export function hasOrderBook(marketId: string): boolean {
  return orderBooks.has(marketId);
}

// Removes an OrderBook for a marketId from memory.
export function deleteOrderBook(marketId: string): boolean {
  return orderBooks.delete(marketId);
}

// Returns total number of registered order books.
export function getOrderBooksCount(): number {
  return orderBooks.size;
}

// this process yeild each user one by one and the .entries() endpoint serves balances of each user one by one 
// to the main 
export function getAllOrderBooks(): IterableIterator<[string, OrderBook]> {
  return orderBooks.entries();
}

// Validates whether the given base token is supported in the engine's token registry.
export function isBaseTokenSupported(baseToken: string): boolean {
  if (!baseToken) return false;
  return baseTokenToMarkets.has(baseToken.toUpperCase());
}

// Retrieves all registered market IDs associated with a given base token.
export function getMarketsForBaseToken(baseToken: string): string[] | undefined {
  if (!baseToken) return undefined;
  return baseTokenToMarkets.get(baseToken.toUpperCase());
}

// Associates a market ID with a base token, strictly preventing duplicate entries.
export function addMarketToBaseToken(baseToken: string, marketId: string): void {
  const rawBase = baseToken.toUpperCase();
  const existingMarkets = baseTokenToMarkets.get(rawBase) ?? [];
  if (!existingMarkets.includes(marketId)) {
    baseTokenToMarkets.set(rawBase, [...existingMarkets, marketId]);
  }
}

// Clears all order books and resets base token mappings (used for test resets).
export function clearOrderBooks(): void {
  orderBooks.clear();
  userOpenOrders.clear();
  baseTokenToMarkets.clear();
  for (const [token, markets] of Object.entries(DEFAULT_BASE_TOKEN_MAP)) {
    baseTokenToMarkets.set(token, [...markets]);
  }
}

// returns all resting open orders for a user straight from engine RAM bro
export function getUserOpenOrdersSnapshot(userId: string): MirroredOpenOrder[] {
  const userOrders = userOpenOrders.get(userId);
  return userOrders ? Array.from(userOrders.values()) : [];
}

// O(1) lookup of a single resting open order by (userId, orderId)
export function getUserOpenOrder(
  userId: string,
  orderId: string,
): MirroredOpenOrder | undefined {
  return userOpenOrders.get(userId)?.get(orderId);
}

// O(1) access to a user's resting open-order map for fast market purges
export function getUserOpenOrdersMap(
  userId: string,
): ReadonlyMap<string, MirroredOpenOrder> | undefined {
  return userOpenOrders.get(userId);
}

// this is the function that would mirror open order back to the
export function MirrorOpenOrder(order: MirroredOpenOrderInput): void {
  const book = orderBooks.get(order.marketId);
  // Normalize orderSide (partial maker updates pass `side`, new orders pass `orderSide`)
  const resolvedSide = order.orderSide || order.side;
  const filledQty = order.filledQty || "0";
  const payloadToStore: MirroredOpenOrder = {
    ...order,
    ...(resolvedSide ? { orderSide: resolvedSide } : {}),
    symbol: order.symbol || book?.symbol || "",
    filledQty,
    status:
      order.status ||
      (parseFloat(filledQty) > 0 ? "PARTIALLY_FILLED" : "OPEN"),
  };

  // keep RAM open_orders index in sync even before async redis hSet finishes bro
  let ordersMap = userOpenOrders.get(order.userId);
  if (!ordersMap) {
    ordersMap = new Map<string, MirroredOpenOrder>();
    userOpenOrders.set(order.userId, ordersMap);
  }
  ordersMap.set(order.orderId, payloadToStore);

  if (!publisher.isOpen) {
    return;
  }

  // we are naming this field as with the data as order.orderId as a single user can have many orders 
  publisher
    .hSet(redisHashKeys.userOpenOrders(order.userId), order.orderId, JSON.stringify(payloadToStore))
    .catch((err) => console.log("THERE HAS BEEN AN ERROR BROOO..", err));
}

export function DeleteMirrordOpenOrder(userId: string, orderId: string) {
  const ordersMap = userOpenOrders.get(userId);
  if (ordersMap) {
    ordersMap.delete(orderId);
    if (ordersMap.size === 0) {
      userOpenOrders.delete(userId);
    }
  }

  if (!publisher.isOpen) {
    return;
  }
  // we delete that pirtuclar order in the engine 
  publisher
    .hDel(redisHashKeys.userOpenOrders(userId), orderId)
    .catch((err) => console.log("THERE HAS BEEN ERROR AS", err));
}
