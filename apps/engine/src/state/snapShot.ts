import { safeDecimal, toDecimalOrZero } from "common";
import { syncAllMarkPricesToRedis } from "../market-data/mark-price.service";
import {
  clearPremiumSamples,
  exportPremiumSamples,
  restorePremiumSamples,
} from "../risk/funding";
import { flushDirtyBalances } from "../streams/publisher";
import type {
  EngineSnapshotClient,
  OrderBook,
  Position,
  PriceLevel,
  UserBalance,
} from "../types";
import { getAllBalances, setBalance } from "./balances";
import { mirrorOrderBookDepth } from "./depthPublisher";
import { MirrorOpenOrder } from "./openOrders";
import { canonicalizePrice, getAllOrderBooks, setOrderBook } from "./orderbooks";
import { getAllPositions, setPosition } from "./positions";
import {
  clearMarkPrices,
  clearPredictedFundingRates,
  getAllMarkPrices,
  getAllPredictedFundingRates,
  setMarkPrice,
  setPredictedFundingRate,
} from "./prices";

export const SNAPSHOT_KEY = "engine:snapshot:latest";

export interface EngineSnapShot {
  version: number;
  timestamp: number;
  lastProcessedStreamId: string;
  balances: [string, UserBalance][];
  positions: [string, Position][];
  orderbooks: {
    marketId: string;
    symbol: string;
    baseToken: string;
    tickSize: string;
    stepSize: string;
    // accept legacy numeric snapshots on restore while writing canonical strings
    lastTradedPrice: string | number;
    bids: [string, PriceLevel][];
    asks: [string, PriceLevel][];
  }[];
  markPrices?: [string, string][];
  predictedFundingRates?: [string, string][];
  premiumSamples?: [string, string[]][];
}

export async function takeEngineSnapShot(
  redisClient: EngineSnapshotClient,
  lastStreamId: string,
): Promise<void> {
  const startTime = performance.now();

  const balances = Array.from(getAllBalances());
  const positions = Array.from(getAllPositions());
  const orderbooks = Array.from(getAllOrderBooks()).map(([, book]) => ({
    marketId: book.marketId,
    symbol: book.symbol,
    tickSize: book.tickSize,
    stepSize: book.stepSize,
    baseToken: book.baseToken,
    lastTradedPrice: book.lastTradedPrice,
    bids: Array.from(book.bids.entries()),
    asks: Array.from(book.asks.entries()),
  }));

  const snapshot: EngineSnapShot = {
    version: 1,
    timestamp: Date.now(),
    lastProcessedStreamId: lastStreamId,
    balances,
    positions,
    orderbooks,
    markPrices: getAllMarkPrices(),
    predictedFundingRates: getAllPredictedFundingRates(),
    premiumSamples: exportPremiumSamples(),
  };

  await redisClient.set(SNAPSHOT_KEY, JSON.stringify(snapshot));

  try {
    if (lastStreamId && lastStreamId !== "0-0") {
      await redisClient.xTrim("engine", "MINID", lastStreamId);
    }
  } catch (err) {
    console.warn(
      "[Snapshot] Failed to trim processed engine stream entries:",
      err,
    );
  }

  const elapsed = (performance.now() - startTime).toFixed(2);
  console.log(
    `[Snapshot] Saved in-memory state in ${elapsed}ms (Bookmark ID: ${lastStreamId})`,
  );
}

// merge older snapshot price keys that only differed by trailing zeros ("100" vs "100.0") so orders never overwrite
export function restoreSideLevels(
  entries: Array<[string, PriceLevel]>,
): Map<string, PriceLevel> {
  const sideMap = new Map<string, PriceLevel>();
  for (const [rawPrice, level] of entries) {
    const key = canonicalizePrice(rawPrice) ?? rawPrice;
    const existing = sideMap.get(key);
    if (existing) {
      existing.orders.push(...level.orders);
      existing.totalQty = toDecimalOrZero(existing.totalQty)
        .plus(toDecimalOrZero(level.totalQty))
        .toString();
    } else {
      sideMap.set(key, {
        orders: [...level.orders],
        totalQty: level.totalQty,
      });
    }
  }
  return sideMap;
}

export async function loadEngineSnapshot(
  redisClient: EngineSnapshotClient,
): Promise<string | null> {
  const raw = await redisClient.get(SNAPSHOT_KEY);
  if (!raw) return null;

  console.log(
    "[Engine Bootstrap] Found latest snapshot, restoring state...",
  );
  const startTime = performance.now();
  let snapshot: EngineSnapShot;
  try {
    snapshot = JSON.parse(raw) as EngineSnapShot;
    if (
      !snapshot ||
      !Array.isArray(snapshot.balances) ||
      !Array.isArray(snapshot.positions) ||
      !Array.isArray(snapshot.orderbooks)
    ) {
      console.error(
        "[Engine Bootstrap] Invalid snapshot schema, falling back to DB",
      );
      return null;
    }
  } catch (err) {
    console.error(
      "[Engine Bootstrap] Corrupt snapshot JSON, falling back to DB:",
      err,
    );
    return null;
  }

  clearMarkPrices();
  if (Array.isArray(snapshot.markPrices)) {
    for (const [baseToken, markPrice] of snapshot.markPrices) {
      if (baseToken && markPrice) {
        setMarkPrice(baseToken, markPrice);
      }
    }
  }

  clearPredictedFundingRates();
  if (Array.isArray(snapshot.predictedFundingRates)) {
    for (const [marketId, rate] of snapshot.predictedFundingRates) {
      if (marketId && typeof rate === "string") {
        setPredictedFundingRate(marketId, rate);
      }
    }
  }

  clearPremiumSamples();
  if (Array.isArray(snapshot.premiumSamples)) {
    restorePremiumSamples(snapshot.premiumSamples);
  }

  for (const [userId, bal] of snapshot.balances) {
    setBalance(userId, bal);
  }

  for (const [posKey, pos] of snapshot.positions) {
    setPosition(posKey, pos);
  }

  for (const snapshotBook of snapshot.orderbooks) {
    const bidsMap = restoreSideLevels(snapshotBook.bids);
    const asksMap = restoreSideLevels(snapshotBook.asks);

    const rawLastTradedPrice = String(snapshotBook.lastTradedPrice ?? "0");
    const book: OrderBook = {
      marketId: snapshotBook.marketId,
      symbol: snapshotBook.symbol,
      baseToken: snapshotBook.baseToken,
      tickSize: snapshotBook.tickSize,
      stepSize: snapshotBook.stepSize,
      lastTradedPrice: safeDecimal(rawLastTradedPrice)?.toString() ?? "0",
      bids: bidsMap,
      asks: asksMap,
    };

    setOrderBook(snapshotBook.marketId, book);

    // rebuild userOpenOrders RAM index + Redis mirror preserving status, leverage, and reduceOnly
    for (const [sideMap, orderSide] of [
      [bidsMap, "BID"],
      [asksMap, "ASK"],
    ] as const) {
      for (const [price, level] of sideMap) {
        for (const order of level.orders) {
          const filledQtyDecimal = safeDecimal(order.filledQty || "0");
          MirrorOpenOrder({
            orderId: order.originalOrderId,
            userId: order.userId,
            marketId: snapshotBook.marketId,
            orderSide,
            orderType: "LIMIT",
            price,
            qty: order.qty,
            filledQty: order.filledQty,
            status: filledQtyDecimal?.gt(0) ? "PARTIALLY_FILLED" : "OPEN",
            leverage: order.leverage,
            reduceOnly: Boolean(order.reduceOnly),
            lockedMargin: order.lockedMargin,
          });
        }
      }
    }
    mirrorOrderBookDepth(snapshotBook.marketId);
  }

  await flushDirtyBalances();
  syncAllMarkPricesToRedis();

  const elapsed = (performance.now() - startTime).toFixed(2);
  console.log(`[Engine Bootstrap] Snapshot restored in ${elapsed}ms.`);
  return snapshot.lastProcessedStreamId;
}
