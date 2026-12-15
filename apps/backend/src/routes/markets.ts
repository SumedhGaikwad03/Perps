import { Router } from "express";
import { prisma } from "db";
import {
  INSURANCE_FUND_USER_ID,
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  type DepthSnapshotPayload,
} from "common";
import { isLoopbackRejected, loopback } from "../services/loopback";
import { adminMiddleware } from "../middleware/auth";
import { redisClient, safeJsonParse } from "../services/redis";
import {
  DEFAULT_MARKET_SNAPSHOT,
  computeMarket24hStats,
  fetchInsuranceFundBalance,
  fetchMarketsSnapshotData,
} from "../services/marketStats";
import type { EngineLoopbackReply } from "../types";
import {
  isPrismaUniqueError,
  parseQueryString,
  sendError,
  validateCreateMarketBody,
} from "../validation";

export const marketRouter = Router();

// public dashboard endpoint showing live exchange reserve balance
marketRouter.get("/insurance-fund", async (_req, res) => {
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
marketRouter.get("/market/depth", async (req, res) => {
  const hasInvalidQueryParam = [
    req.query.marketId,
    req.query.id,
    req.query.symbol,
  ].some((val) => val !== undefined && typeof val !== "string");

  if (hasInvalidQueryParam) {
    return res.status(400).json({
      success: false,
      message: "Invalid query parameter",
    });
  }

  let targetMarketId =
    parseQueryString(req.query.marketId) || parseQueryString(req.query.id);
  const symbol = parseQueryString(req.query.symbol);

  if (!targetMarketId && symbol) {
    const market = await prisma.market.findUnique({
      where: { symbol },
      select: { id: true },
    });
    if (!market) {
      return res
        .status(404)
        .json({ success: false, message: "Market not found" });
    }
    targetMarketId = market.id;
  }

  if (!targetMarketId) {
    return res.status(400).json({
      success: false,
      message: "marketId or symbol is required",
    });
  }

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

// returns all markets with live snapshots and 24h fill metrics
marketRouter.get("/markets", async (_req, res) => {
  const markets = await prisma.market.findMany({
    orderBy: { symbol: "asc" },
  });

  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // batch redis snapshots and 24h fills in two queries to avoid N+1 round-trips
  const [snapshotsByMarket, allFills24h] = await Promise.all([
    fetchMarketsSnapshotData(markets),
    prisma.fill.findMany({
      where: { createdAt: { gte: oneDayAgo } },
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

  const marketsData = markets.map((m) => {
    const snapshot = snapshotsByMarket.get(m.id) ?? DEFAULT_MARKET_SNAPSHOT;
    const fills24h = fillsByMarket.get(m.id) ?? [];
    const stats = computeMarket24hStats(
      fills24h,
      snapshot.markPrice,
      snapshot.lastTradedPrice,
    );

    return {
      id: m.id,
      symbol: m.symbol,
      slug: m.slug,
      baseToken: m.baseToken,
      tickSize: m.tickSize,
      stepSize: m.stepSize,
      imgUrl: m.imgUrl,
      lastTradedPrice: snapshot.lastTradedPrice,
      markPrice: snapshot.markPrice,
      fundingRate: snapshot.fundingRate,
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
marketRouter.get("/live", async (_req, res) => {
  const markets = await prisma.market.findMany({
    orderBy: { symbol: "asc" },
  });

  const [snapshotsByMarket, insuranceFundBalance] = await Promise.all([
    fetchMarketsSnapshotData(markets),
    fetchInsuranceFundBalance(),
  ]);

  const liveData = markets.map((m) => {
    const snapshot = snapshotsByMarket.get(m.id) ?? DEFAULT_MARKET_SNAPSHOT;

    return {
      id: m.id,
      symbol: m.symbol,
      baseToken: m.baseToken,
      markPrice: snapshot.markPrice,
      lastTradedPrice: snapshot.lastTradedPrice,
      fundingRate: snapshot.fundingRate,
      tickSize: m.tickSize,
      stepSize: m.stepSize,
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

marketRouter.post("/admin/market", adminMiddleware, async (req, res) => {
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

  let engineReply: EngineLoopbackReply;
  try {
    engineReply = await loopback({
      messageType: "CREATE_MARKET",
      marketId: createdMarket.id,
      imgUrl: createdMarket.imgUrl || "",
      symbol: createdMarket.symbol,
      slug: createdMarket.slug,
      tickSize: createdMarket.tickSize,
      stepSize: createdMarket.stepSize,
      baseToken,
    });
  } catch (err) {
    // roll back the postgres row if the engine rpc fails or times out so db and ram dont diverge
    await prisma.market
      .delete({ where: { id: createdMarket.id } })
      .catch((delErr) => {
        console.error(
          "[Admin] Failed to roll back market after loopback error:",
          delErr,
        );
      });
    throw err;
  }

  if (isLoopbackRejected(engineReply)) {
    // delete the postgres row when the engine rejects creating the orderbook
    await prisma.market
      .delete({ where: { id: createdMarket.id } })
      .catch((delErr) => {
        console.error(
          "[Admin] Failed to roll back rejected market:",
          delErr,
        );
      });
    return sendError(
      res,
      400,
      engineReply.error || "Engine rejected market creation",
    );
  }

  return res.json({
    id: createdMarket.id,
    message: " well the market request has arrived as  ",
    engineStatus: engineReply,
  });
});
