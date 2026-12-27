import { Router } from "express";
import { isPrismaUniqueError, prisma } from "db";
import {
  INSURANCE_FUND_USER_ID,
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  type DepthSnapshotPayload,
} from "common";
import { sendError } from "../http";
import {
  type EngineLoopbackReply,
  isLoopbackRejected,
  loopback,
} from "../services/loopback";
import { adminMiddleware } from "../middleware/auth";
import {
  adminActionRateLimit,
  marketReadRateLimit,
} from "../middleware/rateLimit";
import { redisClient, safeJsonParse } from "../services/redis";
import {
  DEFAULT_MARKET_SNAPSHOT,
  type RawCandleRow,
  computeMarket24hStats,
  computePriceChangePercent24h,
  fetchInsuranceFundBalance,
  fetchMarketsSnapshotData,
  formatRecentTradeRows,
  normalizeCandleRows,
} from "../services/marketStats";
import {
  parseQueryString,
  validateCandlesQuery,
  validateCreateMarketBody,
  validateRecentTradesQuery,
} from "../validation";

export const marketRouter = Router();

async function resolveMarketIdOrSendError(
  res: Parameters<typeof sendError>[0],
  marketId: string,
  symbol: string,
): Promise<string | null> {
  if (marketId) return marketId;
  if (!symbol) {
    sendError(res, 400, "marketId or symbol is required");
    return null;
  }

  const market = await prisma.market.findUnique({
    where: { symbol },
    select: { id: true },
  });
  if (!market) {
    res.status(404).json({ success: false, message: "Market not found" });
    return null;
  }
  return market.id;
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

  const targetMarketId = await resolveMarketIdOrSendError(
    res,
    parseQueryString(req.query.marketId) || parseQueryString(req.query.id),
    parseQueryString(req.query.symbol),
  );
  if (!targetMarketId) return;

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

  const targetMarketId = await resolveMarketIdOrSendError(
    res,
    parsed.data.marketId,
    parsed.data.symbol,
  );
  if (!targetMarketId) return;

  const { bucketSeconds, limit } = parsed.data;

  const rows = await prisma.$queryRaw<RawCandleRow[]>`
    WITH valid_fills AS (
      SELECT
        (FLOOR(EXTRACT(EPOCH FROM "createdAt"))::bigint / ${bucketSeconds}::bigint) * ${bucketSeconds}::bigint AS bucket,
        CASE WHEN price ~ '^[0-9]+(\\.[0-9]+)?$' THEN price::double precision ELSE NULL END AS p,
        CASE WHEN qty ~ '^[0-9]+(\\.[0-9]+)?$' THEN qty::double precision ELSE NULL END AS q,
        "createdAt",
        id
      FROM "Fill"
      WHERE "marketId" = ${targetMarketId}
        AND price ~ '^[0-9]+(\\.[0-9]+)?$'
        AND qty ~ '^[0-9]+(\\.[0-9]+)?$'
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

  return res.status(200).json({
    success: true,
    data: normalizeCandleRows(rows),
  });
});

// public recent matched fills endpoint so the trade tape initializes from Postgres on market load
marketRouter.get("/market/trades", marketReadRateLimit, async (req, res) => {
  const parsed = validateRecentTradesQuery(req.query);
  if (!parsed.ok) {
    return sendError(res, parsed.status, parsed.message);
  }

  const targetMarketId = await resolveMarketIdOrSendError(
    res,
    parsed.data.marketId,
    parsed.data.symbol,
  );
  if (!targetMarketId) return;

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

  const marketsData = markets.map((m) => {
    const snapshot = snapshotsByMarket.get(m.id) ?? DEFAULT_MARKET_SNAPSHOT;
    const fills24h = fillsByMarket.get(m.id) ?? [];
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
    await rollbackCreatedMarket(createdMarket.id, "loopback error");
    throw err;
  }

  if (isLoopbackRejected(engineReply)) {
    await rollbackCreatedMarket(createdMarket.id, "engine rejected");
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
