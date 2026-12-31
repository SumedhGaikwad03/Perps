import { prisma } from "db";
import { Decimal, safeDecimal } from "common/decimal";
import { REDIS_HASH_DATA_FIELD, redisHashKeys } from "common/redis";
import { INSURANCE_FUND_USER_ID, type CandleBar } from "common/trading";
import type { DepthSnapshotPayload } from "common/ws";
import {
  CANDLE_CACHE_MAX_LIMIT,
  CANDLE_CACHE_TTL_SEC,
  MIN_CANDLE_LOOKBACK_SEC,
} from "../config";
import { redisClient, safeJsonParse } from "./redis";

export interface MarketLiveSnapshot {
  lastTradedPrice: string;
  markPrice: string;
  fundingRate: string;
}

export interface RawCandleRow {
  time: bigint | number | string;
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
  volume: number | string;
}

export type NormalizedCandle = Required<CandleBar>;

export function normalizeCandleRows(
  rows: ReadonlyArray<RawCandleRow>,
): NormalizedCandle[] {
  return rows.map((row) => ({
    time: Number(row.time),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
  }));
}

export function computeCandleLookbackStart(
  bucketSeconds: number,
  limit: number,
  nowMs = Date.now(),
): Date {
  const safeBucket = bucketSeconds > 0 ? Math.floor(bucketSeconds) : 60;
  const safeLimit = limit > 0 ? Math.floor(limit) : CANDLE_CACHE_MAX_LIMIT;
  const lookbackSec = Math.max(
    safeBucket * safeLimit * 4,
    MIN_CANDLE_LOOKBACK_SEC,
  );
  const nowSec = Math.floor(nowMs / 1000);
  const sinceSec =
    Math.floor((nowSec - lookbackSec) / safeBucket) * safeBucket;
  return new Date(Math.max(0, sinceSec) * 1000);
}

function isValidNormalizedCandle(value: unknown): value is NormalizedCandle {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  const time = Number(row.time);
  const open = Number(row.open);
  const high = Number(row.high);
  const low = Number(row.low);
  const close = Number(row.close);
  const volume = row.volume === undefined ? 0 : Number(row.volume);
  return (
    Number.isFinite(time) &&
    time > 0 &&
    Number.isFinite(open) &&
    open > 0 &&
    Number.isFinite(high) &&
    high > 0 &&
    Number.isFinite(low) &&
    low > 0 &&
    Number.isFinite(close) &&
    close > 0 &&
    Number.isFinite(volume) &&
    volume >= 0
  );
}

function parseCachedCandles(
  raw: string | null | undefined,
): NormalizedCandle[] | null {
  const parsed = safeJsonParse<{ candles?: unknown }>(raw, (obj) =>
    Array.isArray(obj.candles),
  );
  if (!parsed || !Array.isArray(parsed.candles)) return null;

  const normalized: NormalizedCandle[] = [];
  for (const item of parsed.candles) {
    if (!isValidNormalizedCandle(item)) {
      return null;
    }
    const row = item as unknown as RawCandleRow;
    normalized.push({
      time: Math.floor(Number(row.time)),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: row.volume === undefined ? 0 : Number(row.volume),
    });
  }
  return normalized;
}

export interface CandleFetchDeps {
  readCache: (key: string) => Promise<string | null | undefined>;
  writeCache: (
    key: string,
    value: string,
    ttlSec: number,
  ) => Promise<unknown>;
  queryCandles: (
    marketId: string,
    bucketSeconds: number,
    sinceDate: Date,
    limit: number,
  ) => Promise<NormalizedCandle[]>;
  queryLatestFillTime?: (marketId: string) => Promise<Date | null>;
  now?: () => number;
}

const inFlightCandleLoads = new Map<string, Promise<NormalizedCandle[]>>();

async function queryMarketCandlesFromDb(
  marketId: string,
  bucketSeconds: number,
  sinceDate: Date,
  limit: number,
): Promise<NormalizedCandle[]> {
  // Guard text-to-float casts in CASE WHEN alone so Postgres never evaluates casts before regex filtering.
  const rows = await prisma.$queryRaw<RawCandleRow[]>`
    WITH valid_fills AS (
      SELECT
        (FLOOR(EXTRACT(EPOCH FROM "createdAt"))::bigint / ${bucketSeconds}::bigint) * ${bucketSeconds}::bigint AS bucket,
        CASE WHEN price ~ '^[0-9]+(\\.[0-9]+)?$' THEN price::double precision ELSE NULL END AS p,
        CASE WHEN qty ~ '^[0-9]+(\\.[0-9]+)?$' THEN qty::double precision ELSE NULL END AS q,
        "createdAt",
        id
      FROM "Fill"
      WHERE "marketId" = ${marketId}
        AND "createdAt" >= ${sinceDate}
    ),
    candles AS (
      SELECT
        bucket,
        (ARRAY_AGG(p ORDER BY "createdAt" ASC, id ASC))[1] AS open,
        MAX(p) AS high,
        MIN(p) AS low,
        (ARRAY_AGG(p ORDER BY "createdAt" DESC, id DESC))[1] AS close,
        SUM(q) AS volume
      FROM valid_fills
      WHERE p > 0 AND q > 0
      GROUP BY bucket
      ORDER BY bucket DESC
      LIMIT ${limit}
    )
    SELECT bucket AS time, open, high, low, close, volume
    FROM candles
    ORDER BY bucket ASC
  `;

  return normalizeCandleRows(rows);
}

const defaultCandleFetchDeps: CandleFetchDeps = {
  readCache: async (key) => (redisClient.isOpen ? redisClient.get(key) : null),
  writeCache: async (key, value, ttlSec) => {
    if (!redisClient.isOpen) return;
    await redisClient.set(key, value, { EX: ttlSec });
  },
  queryCandles: queryMarketCandlesFromDb,
  queryLatestFillTime: async (marketId) => {
    const latest = await prisma.fill.findFirst({
      where: { marketId },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    return latest?.createdAt ?? null;
  },
  now: () => Date.now(),
};

// Reads bounded OHLCV candles via short-TTL Redis read-through cache with single-flight coalescing.
export async function fetchMarketCandles(
  marketId: string,
  bucketSeconds: number,
  limit: number,
  deps: CandleFetchDeps = defaultCandleFetchDeps,
): Promise<NormalizedCandle[]> {
  const boundedLimit = Math.max(1, Math.floor(limit));
  const fetchLimit = Math.max(boundedLimit, CANDLE_CACHE_MAX_LIMIT);
  const cacheKey = `cache:candles:${marketId}:${bucketSeconds}`;
  const inFlightKey = `${cacheKey}:${fetchLimit}`;

  const existingLoad = inFlightCandleLoads.get(inFlightKey);
  if (existingLoad) {
    const fullCandles = await existingLoad;
    return fullCandles.slice(-boundedLimit);
  }

  const loadPromise = (async (): Promise<NormalizedCandle[]> => {
    try {
      const rawCached = await deps.readCache(cacheKey);
      const cached = parseCachedCandles(rawCached);
      if (cached) {
        return cached;
      }
    } catch (err) {
      console.warn(
        "[Backend] Redis candle cache read failed, falling back to Postgres:",
        err,
      );
    }

    const nowMs = deps.now ? deps.now() : Date.now();
    const sinceDate = computeCandleLookbackStart(
      bucketSeconds,
      fetchLimit,
      nowMs,
    );
    let freshCandles = await deps.queryCandles(
      marketId,
      bucketSeconds,
      sinceDate,
      fetchLimit,
    );

    // For idle/paused markets with no recent fills, re-anchor lookback to the latest fill timestamp.
    if (freshCandles.length === 0 && deps.queryLatestFillTime) {
      const latestFillTime = await deps.queryLatestFillTime(marketId);
      if (latestFillTime && latestFillTime.getTime() < sinceDate.getTime()) {
        const anchoredSince = computeCandleLookbackStart(
          bucketSeconds,
          fetchLimit,
          latestFillTime.getTime(),
        );
        freshCandles = await deps.queryCandles(
          marketId,
          bucketSeconds,
          anchoredSince,
          fetchLimit,
        );
      }
    }

    try {
      await deps.writeCache(
        cacheKey,
        JSON.stringify({ candles: freshCandles }),
        CANDLE_CACHE_TTL_SEC,
      );
    } catch (err) {
      console.warn("[Backend] Redis candle cache write failed:", err);
    }

    return freshCandles;
  })();

  inFlightCandleLoads.set(inFlightKey, loadPromise);
  try {
    const fullCandles = await loadPromise;
    return fullCandles.slice(-boundedLimit);
  } finally {
    inFlightCandleLoads.delete(inFlightKey);
  }
}

export function formatRecentTradeRows(
  fills: ReadonlyArray<{
    price: string;
    qty: string;
    createdAt: Date;
    maker_order_id: string;
    taker_order_id: string;
    taker_order: { orderSide: string } | null;
  }>,
): Array<{
  price: string;
  qty: string;
  timestamp: number;
  side: "BUY" | "SELL";
  makerOrderId: string;
  takerOrderId: string;
}> {
  return fills.map((fill) => ({
    price: fill.price,
    qty: fill.qty,
    timestamp: fill.createdAt.getTime(),
    side: fill.taker_order?.orderSide === "BID" ? "BUY" : "SELL",
    makerOrderId: fill.maker_order_id,
    takerOrderId: fill.taker_order_id,
  }));
}

export const DEFAULT_MARKET_SNAPSHOT: MarketLiveSnapshot = {
  lastTradedPrice: "0",
  markPrice: "0",
  fundingRate: "0",
};

// pure 24h fill aggregation using Decimal so volume and bounds never suffer float drift
export function computeMarket24hStats(
  fills: ReadonlyArray<{ price: string; qty: string }>,
  markPrice: string,
  lastTradedPrice: string,
): { high24h: string; low24h: string; volume24h: string } {
  const parsedMarkPrice = safeDecimal(markPrice);
  const parsedLastTradedPrice = safeDecimal(lastTradedPrice);
  const baselinePrice =
    parsedMarkPrice?.gt(0)
      ? parsedMarkPrice
      : parsedLastTradedPrice?.gt(0)
        ? parsedLastTradedPrice
        : new Decimal(0);

  let totalVolume = new Decimal(0);
  let highPrice: Decimal | null = null;
  let lowPrice: Decimal | null = null;

  for (const fill of fills) {
    const fillPrice = safeDecimal(fill.price);
    const fillQty = safeDecimal(fill.qty);
    if (!fillPrice || !fillQty || fillPrice.lte(0) || fillQty.lte(0)) continue;

    totalVolume = totalVolume.plus(fillPrice.times(fillQty));
    if (!highPrice || fillPrice.gt(highPrice)) highPrice = fillPrice;
    if (!lowPrice || fillPrice.lt(lowPrice)) lowPrice = fillPrice;
  }

  return {
    high24h: (highPrice ?? baselinePrice).toString(),
    low24h: (lowPrice ?? baselinePrice).toString(),
    volume24h: totalVolume.toFixed(2),
  };
}

// calculates 24h percentage move from oldest fill in window to latest mark/trade price
export function computePriceChangePercent24h(
  fillsAsc: ReadonlyArray<{ price: string }>,
  markPrice: string,
  lastTradedPrice: string,
): string | undefined {
  let openPrice: Decimal | null = null;
  for (const fill of fillsAsc) {
    const fillPrice = safeDecimal(fill.price);
    if (fillPrice?.gt(0)) {
      openPrice = fillPrice;
      break;
    }
  }
  if (!openPrice) return undefined;

  const parsedLastTradedPrice = safeDecimal(lastTradedPrice);
  const parsedMarkPrice = safeDecimal(markPrice);
  const closePrice = parsedLastTradedPrice?.gt(0)
    ? parsedLastTradedPrice
    : parsedMarkPrice?.gt(0)
      ? parsedMarkPrice
      : null;
  if (!closePrice) return undefined;

  const changePercent = closePrice.minus(openPrice).dividedBy(openPrice).times(100);
  return `${changePercent.gte(0) ? "+" : ""}${changePercent.toFixed(2)}%`;
}

// fetches depth + mark prices for all markets in 1 hGetAll + 1 redis pipeline batch
export async function fetchMarketsSnapshotData(
  markets: ReadonlyArray<{ id: string; baseToken: string }>,
): Promise<Map<string, MarketLiveSnapshot>> {
  const snapshots = new Map<string, MarketLiveSnapshot>();
  if (markets.length === 0) return snapshots;

  const tx = redisClient.multi();
  for (const market of markets) {
    tx.hGet(redisHashKeys.marketDepth(market.id), REDIS_HASH_DATA_FIELD);
    tx.hGet(redisHashKeys.marketMarkPrice(market.id), REDIS_HASH_DATA_FIELD);
  }

  const [markPricesByToken, multiResults] = await Promise.all([
    redisClient.hGetAll(redisHashKeys.marketMarkPrices),
    tx.exec(),
  ]);

  for (const [index, market] of markets.entries()) {
    const rawDepth = multiResults[index * 2];
    const rawMarketMark = multiResults[index * 2 + 1];

    const depth = safeJsonParse<DepthSnapshotPayload>(
      typeof rawDepth === "string" ? rawDepth : null,
    );
    const lastTradedPrice = depth?.lastTradedPrice ?? "0";
    const rawMarkPrice =
      markPricesByToken[market.baseToken] ||
      (typeof rawMarketMark === "string" ? rawMarketMark : undefined) ||
      (depth?.markPrice ? String(depth.markPrice) : undefined);

    const parsedMark = safeDecimal(rawMarkPrice);
    const markPrice =
      parsedMark?.gt(0) && rawMarkPrice
        ? rawMarkPrice
        : lastTradedPrice || "0";

    snapshots.set(market.id, {
      lastTradedPrice,
      markPrice,
      fundingRate: depth?.fundingRate ?? "0",
    });
  }

  return snapshots;
}

export interface InsuranceFundDeps {
  readRedisBalance: () => Promise<string | null | undefined>;
  readDbBalance: () => Promise<string | null | undefined>;
}

const defaultInsuranceFundDeps: InsuranceFundDeps = {
  readRedisBalance: () =>
    redisClient.hGet(
      redisHashKeys.userBalances(INSURANCE_FUND_USER_ID),
      REDIS_HASH_DATA_FIELD,
    ),
  readDbBalance: async () => {
    const wallet = await prisma.wallet.findUnique({
      where: { userId: INSURANCE_FUND_USER_ID },
      select: { amountAvail: true },
    });
    return wallet?.amountAvail;
  },
};

// reads live reserve balance from redis first (degrading cleanly on redis error) and falls back to postgres
export async function fetchInsuranceFundBalance(
  deps: InsuranceFundDeps = defaultInsuranceFundDeps,
): Promise<string> {
  try {
    const raw = await deps.readRedisBalance();
    const parsed = safeJsonParse<{ available_bal?: string | number }>(raw);
    if (parsed?.available_bal !== undefined) {
      return String(parsed.available_bal);
    }
  } catch (err) {
    console.warn(
      "[Backend] Redis insurance fund lookup failed, falling back to Postgres:",
      err,
    );
  }

  const dbAvail = await deps.readDbBalance();
  return dbAvail ?? "0";
}
