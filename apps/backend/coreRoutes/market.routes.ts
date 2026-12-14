import { Router } from "express";
import { prisma } from "db";
import {
  REDIS_HASH_DATA_FIELD,
  SUPPORTED_BASE_TOKEN,
  redisHashKeys,
  type BaseToken,
  type DepthSnapshotPayload,
} from "common";

import { adminMiddleWare } from "../middleWare/authMiddleware";
import { loopback } from "../loopback";
import { redisClient, safeJsonParse } from "../redis";

export const marketRouter = Router();

const INSURANCE_FUND_USER_ID = "exchange_insurance_fund";

interface MarketLiveSnapshot {
  lastTradedPrice: string;
  markPrice: string;
  fundingRate: string;
}

function isSupportedBaseToken(token: unknown): token is BaseToken {
  return (
    typeof token === "string" &&
    (SUPPORTED_BASE_TOKEN as readonly string[]).includes(token)
  );
}

// Fetches depth + mark prices for all markets in 1 hGetAll + 1 Redis pipeline batch.
async function fetchMarketsSnapshotData(
  markets: Array<{ id: string; baseToken: string }>,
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

  for (let i = 0; i < markets.length; i++) {
    const m = markets[i]!;
    const rawDepth = multiResults[i * 2];
    const rawMarketMark = multiResults[i * 2 + 1];

    const depth = safeJsonParse<DepthSnapshotPayload>(
      typeof rawDepth === "string" ? rawDepth : null,
    );
    const lastTradedPrice = depth?.lastTradedPrice ?? "0";
    const rawMarkPrice =
      markPricesByToken[m.baseToken] ||
      (typeof rawMarketMark === "string" ? rawMarketMark : undefined) ||
      (depth?.markPrice ? String(depth.markPrice) : undefined);

    const markPrice =
      rawMarkPrice && parseFloat(rawMarkPrice) > 0
        ? rawMarkPrice
        : lastTradedPrice || "0";

    snapshots.set(m.id, {
      lastTradedPrice,
      markPrice,
      fundingRate: depth?.fundingRate ?? "0",
    });
  }

  return snapshots;
}

// grab the live exchange reserve balance from redis first (since the engine mirrors 
// every fee & liq there instantly)
// and fall back to postgres wallet if redis hasnt synced yet bro
async function fetchInsuranceFundBalance(): Promise<string> {
  try {
    const raw = await redisClient.hGet(redisHashKeys.userBalances(INSURANCE_FUND_USER_ID), REDIS_HASH_DATA_FIELD);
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

// public dashboard endpoint so anyone can inspect how much reserve the exchange holds right now
marketRouter.get("/insurance-fund", async (_req, res) => {
  try {
    const balance = await fetchInsuranceFundBalance();
    return res.status(200).json({
      success: true,
      data: {
        accountId: INSURANCE_FUND_USER_ID,
        balance,
      },
    });
  } catch (error) {
    console.error("Error in /insurance-fund:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error fetching insurance fund balance",
    });
  }
});

// this endpoint will fetch the depth of the orderbook directly from redis 
// so that we dont hit the matching engine stream and cause delay for the trades

marketRouter.get("/market/depth", async (req, res) => {
  try {
    const marketId = (req.query.marketId as string) || (req.query.id as string);
    const symbol = req.query.symbol as string;

    let targetMarketId = marketId;

    // if user passed symbol insted of market id we find the market id first
    if (!targetMarketId && symbol) {
      const market = await prisma.market.findUnique({
        where: { symbol },
        select: { id: true },
      });
      if (!market) {
        return res.status(404).json({ success: false, message: "Market not found" });
      }
      targetMarketId = market.id;
    }

    if (!targetMarketId) {
      return res.status(400).json({
        success: false,
        message: "marketId or symbol is required",
      });
    }

    // time to fetch the depth data form redis in memory mirror
    const rawDepth = await redisClient.hGet(redisHashKeys.marketDepth(targetMarketId), REDIS_HASH_DATA_FIELD);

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
  } catch (error) {
    console.error("Error in /market/depth:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error fetching orderbook depth",
    });
  }
});

// this endpoint pulls all the markets that are active with 24h volume and stats for the frontend

marketRouter.get("/markets", async (_req, res) => {
  try {
    const markets = await prisma.market.findMany({
      orderBy: { symbol: "asc" },
    });

    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    // Fetch batched Redis snapshots and all 24h fills in one Postgres query (avoids N+1 queries).
    const [snapshotsByMarket, allFills24h] = await Promise.all([
      fetchMarketsSnapshotData(markets),
      prisma.fill.findMany({
        where: {
          createdAt: { gte: oneDayAgo },
        },
        select: { marketId: true, price: true, qty: true },
      }),
    ]);

    const fillsByMarket = new Map<string, Array<{ price: string; qty: string }>>();
    for (const fill of allFills24h) {
      const list = fillsByMarket.get(fill.marketId);
      if (list) {
        list.push(fill);
      } else {
        fillsByMarket.set(fill.marketId, [fill]);
      }
    }

    const marketsData = markets.map((m) => {
      const snapshot = snapshotsByMarket.get(m.id) ?? {
        lastTradedPrice: "0",
        markPrice: "0",
        fundingRate: "0",
      };
      const { lastTradedPrice, markPrice, fundingRate } = snapshot;
      const fills24h = fillsByMarket.get(m.id) ?? [];

      // now as we have all the fills with us then we can find the volume by doing pricex quantity
      let volume24h = 0;
      const baselinePrice = parseFloat(markPrice) > 0 ? parseFloat(markPrice) : (parseFloat(lastTradedPrice) || 0);
      let high24h = baselinePrice;
      let low24h = baselinePrice;

      if (fills24h.length > 0) {
        high24h = -Infinity;
        low24h = Infinity;
        const ltp = baselinePrice;
        for (const fill of fills24h) {
          const p = parseFloat(fill.price);
          const q = parseFloat(fill.qty);
          // Skip anomalous test fills that diverge by more than 5x or 80% from last traded price
          // as the last traded price should not be an invaild ambigoius amount that we use for calaulations
          if (ltp > 100 && (p < ltp * 0.2 || p > ltp * 5)) continue;
          volume24h += p * q;
          // simple mech to calualte 24h hifh and 24 low for both
          if (p > high24h) high24h = p;
          if (p < low24h) low24h = p;
        }
        if (high24h === -Infinity) high24h = ltp;
        if (low24h === Infinity) low24h = ltp;
      }

      return {
        id: m.id,
        symbol: m.symbol,
        slug: m.slug,
        baseToken: m.baseToken,
        tickSize: m.tickSize,
        stepSize: m.stepSize,
        imgUrl: m.imgUrl,
        lastTradedPrice,
        markPrice,
        fundingRate,
        high24h: high24h === -Infinity ? markPrice : high24h.toString(),
        low24h: low24h === Infinity ? markPrice : low24h.toString(),
        volume24h: volume24h.toFixed(2),
      };
    });

    return res.status(200).json({
      success: true,
      data: marketsData,
    });
  } catch (error) {
    console.error("Error in /markets:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error fetching markets",
    });
  }
});

// Live system and markets status endpoint
marketRouter.get("/live", async (_req, res) => {
  try {
    const markets = await prisma.market.findMany({
      orderBy: { symbol: "asc" },
    });

    const [snapshotsByMarket, insuranceFundBalance] = await Promise.all([
      fetchMarketsSnapshotData(markets),
      fetchInsuranceFundBalance(),
    ]);

    const liveData = markets.map((m) => {
      const snapshot = snapshotsByMarket.get(m.id) ?? {
        lastTradedPrice: "0",
        markPrice: "0",
        fundingRate: "0",
      };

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
  } catch (error) {
    console.error("Error in /live:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error fetching live status",
    });
  }
});

marketRouter.get("/markets/live", async (_req, res) => {
  return res.redirect(307, "/api/v1/live");
});


marketRouter.post("/admin/market", adminMiddleWare, async (req, res) => {
  try {
    // we destructure the incoming request into the market parameters
    const {
      symbol,
      slug,
      imgUrl,
      tickSize = "0.1",
      stepSize = "0.001",
      baseToken,
    } = req.body;

    // check for any missing arguments here
    if (!symbol || !slug || !baseToken || !imgUrl) {
      return res
        .status(400)
        .json({ message: "The body is for request is not complete bro  " });
    }

    if (!isSupportedBaseToken(baseToken)) {
      return res
        .status(400)
        .json({ message: "Unsupported base token bro" });
    }

    // now to check if the tick size is vaild or not

    const numTick = Number(tickSize);
    const numStep = Number(stepSize);

    if (
      !isFinite(numTick) ||
      !isFinite(numStep) ||
      numTick <= 0 ||
      numStep <= 0
    ) {
      return res
        .status(400)
        .json({ message: "The tick and step size are not vaild bro" });
    }

    // check for duplicate markets (symbol and slug must be unique)
    const existingMarket = await prisma.market.findFirst({
      where: {
        OR: [{ symbol }, { slug }],
      },
    });

    if (existingMarket) {
      return res
        .status(409)
        .json({ message: `Market already exists with symbol '${existingMarket.symbol}' or slug '${existingMarket.slug}'` });
    }

    // actual market creataion happens here
    const response = await prisma.market.create({
      data: {
        slug: slug,
        symbol: symbol,
        imgUrl: imgUrl || null,
        tickSize: tickSize,
        stepSize: stepSize,
        baseToken: baseToken,
      },
    });

    // at the same time er notify the engne that the market is created so that there is  no dupiction happening in the database and thr
    // in memory engine here
    const queuedLoopbackResponse = await loopback({
      messageType: "CREATE_MARKET",
      marketId: response.id,
      imgUrl: response.imgUrl || "",
      symbol: response.symbol,
      slug: response.slug,
      tickSize: response.tickSize,
      stepSize: response.stepSize,
      baseToken: baseToken,
    });
    return res.json({
      id: response.id,
      message: " well the market request has arrived as  ",
      engineStatus: queuedLoopbackResponse,
    });
  } catch (error: any) {
    console.error("Admin create market error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        message: "Market already exists",
      });
    }

    return res
      .status(500)
      .json({ error: "Internal Server Error", details: String(error) });
  }
}); 
