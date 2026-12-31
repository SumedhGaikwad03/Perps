import { Router } from "express";
import { isPrismaUniqueError, prisma } from "db";
import { REDIS_HASH_DATA_FIELD, redisHashKeys } from "common/redis";
import { INSURANCE_FUND_USER_ID } from "common/trading";
import type { DepthSnapshotPayload } from "common/ws";
import { dispatchLoopback, sendError } from "../http";
import { adminMiddleware } from "../middleware/auth";
import {
  adminActionRateLimit,
  marketReadRateLimit,
} from "../middleware/rateLimit";
import { redisClient, safeJsonParse } from "../services/redis";
import {
  DEFAULT_MARKET_SNAPSHOT,
  computeMarket24hStats,
  computePriceChangePercent24h,
  fetchInsuranceFundBalance,
  fetchMarketCandles,
  fetchMarketsSnapshotData,
  formatRecentTradeRows,
} from "../services/marketStats";
import {
  validateCandlesQuery,
  validateCreateMarketBody,
  validateMarketTargetQuery,
  validateRecentTradesQuery,
} from "./markets.validation";

export const marketRouter = Router();

async function resolveMarketId(
  marketId: string,
  symbol: string,
): Promise<
  | { ok: true; marketId: string }
  | { ok: false; status: number; message: string }
> {
  if (marketId) return { ok: true, marketId };
  if (!symbol) {
    return { ok: false, status: 400, message: "marketId or symbol is required" };
  }

  const market = await prisma.market.findUnique({
    where: { symbol },
    select: { id: true },
  });
  if (!market) {
    return { ok: false, status: 404, message: "Market not found" };
  }
  return { ok: true, marketId: market.id };
}

// public dashboard endpoint showing live exchange reserve balance
marketRouter.get("/insurance-fund", marketReadRateLimit, async (_req, res) => {
  const balance = await fetchInsuranceFundBalance();
  return res.status(200).json({
    success: true,
    data: {
      accountId: INSURANCE_FUND_USER_ID,
      balance,
    },
  });
});

// reads L2 depth directly from redis so orderbook polls never touch the matching stream
marketRouter.get("/market/depth", marketReadRateLimit, async (req, res) => {
  const parsed = validateMarketTargetQuery(req.query);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }

  const resolved = await resolveMarketId(
    parsed.data.marketId,
    parsed.data.symbol,
  );
  if (!resolved.ok) {
    return sendError(res, resolved.status, resolved.message);
  }
  const targetMarketId = resolved.marketId;

  const rawDepth = await redisClient.hGet(
    redisHashKeys.marketDepth(targetMarketId),
    REDIS_HASH_DATA_FIELD,
  );
  const depth = safeJsonParse<DepthSnapshotPayload>(rawDepth);

  if (!depth) {
    return res.status(200).json({
      success: true,
      data: {
        marketId: targetMarketId,
        bids: [],
        asks: [],
        lastTradedPrice: "0",
        timestamp: Date.now(),
      },
    });
  }

  return res.status(200).json({
    success: true,
    data: depth,
  });
});

// public OHLCV candles aggregated directly from Fill table so charts load real history cleanly
marketRouter.get("/market/candles", marketReadRateLimit, async (req, res) => {
  const parsed = validateCandlesQuery(req.query);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }

  const resolved = await resolveMarketId(
    parsed.data.marketId,
    parsed.data.symbol,
  );
  if (!resolved.ok) {
    return sendError(res, resolved.status, resolved.message);
  }

  const candles = await fetchMarketCandles(
    resolved.marketId,
    parsed.data.bucketSeconds,
    parsed.data.limit,
  );

  return res.status(200).json({
    success: true,
    data: candles,
  });
});

// public recent matched fills endpoint so the trade tape initializes from Postgres on market load
marketRouter.get("/market/trades", marketReadRateLimit, async (req, res) => {
  const parsed = validateRecentTradesQuery(req.query);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }

  const resolved = await resolveMarketId(
    parsed.data.marketId,
    parsed.data.symbol,
  );
  if (!resolved.ok) {
    return sendError(res, resolved.status, resolved.message);
  }
  const targetMarketId = resolved.marketId;

  const fills = await prisma.fill.findMany({
    where: { marketId: targetMarketId },
    orderBy: { createdAt: "desc" },
    take: parsed.data.limit,
    select: {
      price: true,
      qty: true,
      createdAt: true,
      maker_order_id: true,
      taker_order_id: true,
      taker_order: { select: { orderSide: true } },
    },
  });

  return res.status(200).json({
    success: true,
    data: formatRecentTradeRows(fills),
  });
});

// returns all markets with live snapshots and 24h fill metrics
marketRouter.get("/markets", marketReadRateLimit, async (_req, res) => {
  const markets = await prisma.market.findMany({
    orderBy: { symbol: "asc" },
  });

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // batch redis snapshots and 24h fills in two queries to avoid N+1 round-trips
  const [snapshotsByMarket, allFills24h] = await Promise.all([
    fetchMarketsSnapshotData(markets),
    prisma.fill.findMany({
      where: { createdAt: { gte: oneDayAgo } },
      orderBy: { createdAt: "asc" },
      select: { marketId: true, price: true, qty: true },
    }),
  ]);

  const fillsByMarket = new Map<
    string,
    Array<{ price: string; qty: string }>
  >();
  for (const fill of allFills24h) {
    const list = fillsByMarket.get(fill.marketId);
    if (list) {
      list.push(fill);
    } else {
      fillsByMarket.set(fill.marketId, [fill]);
    }
  }

  const marketsData = markets.map((market) => {
    const snapshot = snapshotsByMarket.get(market.id) ?? DEFAULT_MARKET_SNAPSHOT;
    const fills24h = fillsByMarket.get(market.id) ?? [];
    const stats = computeMarket24hStats(
      fills24h,
      snapshot.markPrice,
      snapshot.lastTradedPrice,
    );

    const priceChangePercent24h = computePriceChangePercent24h(
      fills24h,
      snapshot.markPrice,
      snapshot.lastTradedPrice,
    );

    return {
      id: market.id,
      symbol: market.symbol,
      slug: market.slug,
      baseToken: market.baseToken,
      tickSize: market.tickSize,
      stepSize: market.stepSize,
      imgUrl: market.imgUrl,
      lastTradedPrice: snapshot.lastTradedPrice,
      markPrice: snapshot.markPrice,
      fundingRate: snapshot.fundingRate,
      priceChangePercent24h,
      high24h: stats.high24h,
      low24h: stats.low24h,
      volume24h: stats.volume24h,
    };
  });

  return res.status(200).json({
    success: true,
    data: marketsData,
  });
});

// live system and markets status endpoint
marketRouter.get("/live", marketReadRateLimit, async (_req, res) => {
  const markets = await prisma.market.findMany({
    orderBy: { symbol: "asc" },
  });

  const [snapshotsByMarket, insuranceFundBalance] = await Promise.all([
    fetchMarketsSnapshotData(markets),
    fetchInsuranceFundBalance(),
  ]);

  const liveData = markets.map((market) => {
    const snapshot = snapshotsByMarket.get(market.id) ?? DEFAULT_MARKET_SNAPSHOT;

    return {
      id: market.id,
      symbol: market.symbol,
      baseToken: market.baseToken,
      markPrice: snapshot.markPrice,
      lastTradedPrice: snapshot.lastTradedPrice,
      fundingRate: snapshot.fundingRate,
      tickSize: market.tickSize,
      stepSize: market.stepSize,
      status: "TRADING",
    };
  });

  return res.status(200).json({
    success: true,
    status: "ONLINE",
    timestamp: Date.now(),
    activeMarketsCount: markets.length,
    insuranceFundBalance,
    markets: liveData,
  });
});

async function rollbackCreatedMarket(
  marketId: string,
  reason: string,
): Promise<void> {
  await prisma.market.delete({ where: { id: marketId } }).catch((delErr) => {
    console.error(`[Admin] Failed to roll back market (${reason}):`, delErr);
  });
}

marketRouter.post(
  "/admin/market",
  adminActionRateLimit,
  adminMiddleware,
  async (req, res) => {
  const parsed = validateCreateMarketBody(req.body);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }
  const { symbol, slug, imgUrl, tickSize, stepSize, baseToken } = parsed.data;

  // backend is the single postgres writer so immediate fetchMarkets() reads and unique constraints stay atomic
  const createdMarket = await prisma.market
    .create({
      data: {
        slug,
        symbol,
        imgUrl: imgUrl || null,
        tickSize,
        stepSize,
        baseToken,
      },
    })
    .catch((err: unknown) => {
      if (isPrismaUniqueError(err)) return null;
      throw err;
    });

  if (!createdMarket) {
    return sendError(res, 409, "Market already exists");
  }

  const rpc = await dispatchLoopback(
    res,
    {
      messageType: "CREATE_MARKET",
      marketId: createdMarket.id,
      imgUrl: createdMarket.imgUrl || "",
      symbol: createdMarket.symbol,
      slug: createdMarket.slug,
      tickSize: createdMarket.tickSize,
      stepSize: createdMarket.stepSize,
      baseToken,
    },
    {
      defaultRejectionMessage: "Engine rejected market creation",
      onFailure: () =>
        rollbackCreatedMarket(createdMarket.id, "engine unavailable or rejected"),
    },
  );
  if (!rpc.ok) return;

  return res.json({
    id: createdMarket.id,
    message: " well the market request has arrived as  ",
    engineStatus: rpc.data,
  });
});
