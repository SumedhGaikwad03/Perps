import { prisma } from "db";
import {
  Decimal,
  INSURANCE_FUND_USER_ID,
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  safeDecimal,
  type DepthSnapshotPayload,
} from "common";
import { redisClient, safeJsonParse } from "../redis";
import type { MarketLiveSnapshot } from "../types";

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

    // skip anomalous test fills that diverge wildly (>5x or <20%) from a high baseline price
    if (
      dBaseline.gt(100) &&
      (p.lt(dBaseline.times("0.2")) || p.gt(dBaseline.times(5)))
    ) {
      continue;
    }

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

// reads live reserve balance from redis first (engine mirrors fees/liquidations there) and falls back to postgres
export async function fetchInsuranceFundBalance(): Promise<string> {
  try {
    const raw = await redisClient.hGet(
      redisHashKeys.userBalances(INSURANCE_FUND_USER_ID),
      REDIS_HASH_DATA_FIELD,
    );
    const parsed = safeJsonParse<{ available_bal?: string | number }>(raw);
    if (parsed?.available_bal !== undefined) {
      return String(parsed.available_bal);
    }

    const wallet = await prisma.wallet.findUnique({
      where: { userId: INSURANCE_FUND_USER_ID },
      select: { amountAvail: true },
    });
    return wallet?.amountAvail ?? "0";
  } catch {
    return "0";
  }
}
