import {
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  redisPubChannels,
  toDecimalOrZero,
  type DepthSnapshotPayload,
} from "common";
import { publisher } from "../streams/publisher";
import { isEngineReplayMode } from "../utils/engineMode";
import { getOrderBook, getSortedBookPrices } from "./orderbooks";
import { getMarkPrice, getPredictedFundingRate } from "./prices";

// debounce timers per market so rapid bot quote bursts dont re-sort and stringify the book 14x in 1ms
const pendingDepthTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function mirrorOrderBookDepth(marketId: string, depth = 50): void {
  if (isEngineReplayMode() || !publisher.isOpen) return;

  if (pendingDepthTimers.has(marketId)) return;

  const timer = setTimeout(() => {
    pendingDepthTimers.delete(marketId);
    publishDepthSnapshot(marketId, depth);
  }, 25);

  pendingDepthTimers.set(marketId, timer);
}

export function clearPendingDepthTimers(): void {
  for (const timer of pendingDepthTimers.values()) {
    clearTimeout(timer);
  }
  pendingDepthTimers.clear();
}

// read-only snapshot publisher so debounced timers never mutate book maps outside withEngineLock
function publishDepthSnapshot(marketId: string, depth = 50): void {
  if (!publisher.isOpen) return;
  const book = getOrderBook(marketId);
  if (!book) return;

  const bids: [string, string][] = [];
  for (const price of getSortedBookPrices(book, "BID")) {
    const level = book.bids.get(price);
    if (
      !level ||
      level.orders.length === 0 ||
      toDecimalOrZero(level.totalQty).lte("1e-12")
    ) {
      continue;
    }
    bids.push([price, level.totalQty]);
    if (bids.length >= depth) break;
  }

  const asks: [string, string][] = [];
  for (const price of getSortedBookPrices(book, "ASK")) {
    const level = book.asks.get(price);
    if (
      !level ||
      level.orders.length === 0 ||
      toDecimalOrZero(level.totalQty).lte("1e-12")
    ) {
      continue;
    }
    asks.push([price, level.totalQty]);
    if (asks.length >= depth) break;
  }

  const depthPayload: DepthSnapshotPayload = {
    marketId,
    symbol: book.symbol,
    lastTradedPrice: book.lastTradedPrice,
    markPrice: getMarkPrice(book.baseToken) || book.lastTradedPrice,
    fundingRate: getPredictedFundingRate(marketId) ?? "0",
    bids,
    asks,
    timestamp: Date.now(),
  };

  const payload = JSON.stringify(depthPayload);

  const tx = publisher.multi();
  tx.hSet(redisHashKeys.marketDepth(marketId), REDIS_HASH_DATA_FIELD, payload);
  tx.hSet(
    redisHashKeys.marketDepth(book.symbol),
    REDIS_HASH_DATA_FIELD,
    payload,
  );
  tx.publish(redisPubChannels.depth(marketId), payload);
  tx.publish(redisPubChannels.depth(book.symbol), payload);
  tx.exec().catch((error) => {
    console.error("There was an error in mirroring depth snapshot:", error);
  });
}
