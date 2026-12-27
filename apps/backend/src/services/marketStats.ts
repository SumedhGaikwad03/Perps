import { prisma } from "db";
import { Decimal, safeDecimal } from "common/decimal";
import { REDIS_HASH_DATA_FIELD, redisHashKeys } from "common/redis";
import { INSURANCE_FUND_USER_ID } from "common/trading";
import type { DepthSnapshotPayload } from "common/ws";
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

export interface NormalizedCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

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

export async function fetchMarketCandles(
  marketId: string,
  bucketSeconds: number,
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
  const dMark = safeDecimal(markPrice);
  const dLtp = safeDecimal(lastTradedPrice);
  const dBaseline =
    dMark?.gt(0) ? dMark : dLtp?.gt(0) ? dLtp : new Decimal(0);

  let dVolume = new Decimal(0);
  let dHigh: Decimal | null = null;
  let dLow: Decimal | null = null;

  for (const fill of fills) {
    const p = safeDecimal(fill.price);
    const q = safeDecimal(fill.qty);
    if (!p || !q || p.lte(0) || q.lte(0)) continue;

    dVolume = dVolume.plus(p.times(q));
    if (!dHigh || p.gt(dHigh)) dHigh = p;
    if (!dLow || p.lt(dLow)) dLow = p;
  }

  return {
    high24h: (dHigh ?? dBaseline).toString(),
    low24h: (dLow ?? dBaseline).toString(),
    volume24h: dVolume.toFixed(2),
  };
}

// calculates 24h percentage move from oldest fill in window to latest mark/trade price
export function computePriceChangePercent24h(
  fillsAsc: ReadonlyArray<{ price: string }>,
  markPrice: string,
  lastTradedPrice: string,
): string | undefined {
  let dOpen: Decimal | null = null;
  for (const fill of fillsAsc) {
    const p = safeDecimal(fill.price);
    if (p?.gt(0)) {
      dOpen = p;
      break;
    }
  }
  if (!dOpen) return undefined;

  const dLtp = safeDecimal(lastTradedPrice);
  const dMark = safeDecimal(markPrice);
  const dClose = dLtp?.gt(0) ? dLtp : dMark?.gt(0) ? dMark : null;
  if (!dClose) return undefined;

  const pct = dClose.minus(dOpen).dividedBy(dOpen).times(100);
  return `${pct.gte(0) ? "+" : ""}${pct.toFixed(2)}%`;
}

// fetches depth + mark prices for all markets in 1 hGetAll + 1 redis pipeline batch
export async function fetchMarketsSnapshotData(
  markets: ReadonlyArray<{ id: string; baseToken: string }>,
): Promise<Map<string, MarketLiveSnapshot>> {
  const snapshots = new Map<string, MarketLiveSnapshot>();
  if (markets.length === 0) return snapshots;

  const tx = redisClient.multi();
  for (const m of markets) {
    tx.hGet(redisHashKeys.marketDepth(m.id), REDIS_HASH_DATA_FIELD);
    tx.hGet(redisHashKeys.marketMarkPrice(m.id), REDIS_HASH_DATA_FIELD);
  }

  const [markPricesByToken, multiResults] = await Promise.all([
    redisClient.hGetAll(redisHashKeys.marketMarkPrices),
    tx.exec(),
  ]);

  for (const [i, market] of markets.entries()) {
    const rawDepth = multiResults[i * 2];
    const rawMarketMark = multiResults[i * 2 + 1];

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
