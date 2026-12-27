import { prisma } from "db";
import { Router } from "express";
import { safeDecimal } from "common/decimal";
import { REDIS_HASH_DATA_FIELD, redisHashKeys } from "common/redis";
import type {
  UserBalanceSnapshot,
  UserOpenOrderSnapshot,
  UserPositionSnapshot,
} from "common/ws";
import { TRADE_HISTORY_LIMIT } from "../config";
import { authMiddleware, requireUserId } from "../middleware/auth";
import { userReadRateLimit } from "../middleware/rateLimit";
import { redisClient, safeJsonParse } from "../services/redis";

export const userRouter = Router();

function isValidBalanceRecord(obj: Record<string, unknown>): boolean {
  return (
    (typeof obj.available_bal === "string" ||
      typeof obj.available_bal === "number") &&
    (typeof obj.locked_bal === "string" || typeof obj.locked_bal === "number")
  );
}

// fetches live user balances, open positions, and resting orders straight from redis
userRouter.get(
  "/live",
  authMiddleware,
  userReadRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const [rawBalances, rawPositions, rawOpenOrders] = await Promise.all([
    redisClient.hGet(redisHashKeys.userBalances(userId), REDIS_HASH_DATA_FIELD),
    redisClient.hGetAll(redisHashKeys.userPositions(userId)),
    redisClient.hGetAll(redisHashKeys.userOpenOrders(userId)),
  ]);

  const openOrders = rawOpenOrders
    ? Object.values(rawOpenOrders)
        .map((openString) =>
          safeJsonParse<Partial<UserOpenOrderSnapshot>>(openString),
        )
        .filter((o): o is Partial<UserOpenOrderSnapshot> => {
          if (!o) return false;
          if (o.status === "FILLED" || o.status === "CANCELLED") return false;
          const dQty = safeDecimal(o.qty ?? "0");
          const dFilled = safeDecimal(o.filledQty ?? "0");
          if (dQty && dFilled && dQty.gt(0) && dFilled.gte(dQty)) {
            return false;
          }
          return true;
        })
    : [];

  const parsedBalances = safeJsonParse<UserBalanceSnapshot>(
    rawBalances,
    isValidBalanceRecord,
  );
  const balances: UserBalanceSnapshot = parsedBalances
    ? {
        available_bal: String(parsedBalances.available_bal),
        locked_bal: String(parsedBalances.locked_bal),
      }
    : {
        available_bal: "0",
        locked_bal: "0",
      };

  // skip stale zero-qty positions so UI hydration matches engine RAM
  const positions = rawPositions
    ? Object.values(rawPositions)
        .map((posStr) =>
          safeJsonParse<Partial<UserPositionSnapshot>>(posStr),
        )
        .filter((pos): pos is Partial<UserPositionSnapshot> => {
          if (!pos) return false;
          const rawQty =
            typeof pos.qty === "string" || typeof pos.qty === "number"
              ? pos.qty
              : null;
          const dQty = safeDecimal(rawQty);
          return Boolean(dQty?.gt(0));
        })
    : [];

  return res.status(200).json({
    message: "The positions and balances for the user is as follows bro",
    // keep "SUCESSS" and "postions" wire keys for web and bot consumers
    status: "SUCESSS",
    data: {
      postions: positions,
      balances,
      openOrders,
    },
  });
});

// fetches recent matched fills for this user from postgres so redis stays lean
userRouter.get(
  "/tradeHistory",
  authMiddleware,
  userReadRateLimit,
  async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const fills = await prisma.fill.findMany({
    where: {
      OR: [{ taker_id: userId }, { maker_id: userId }],
    },
    include: {
      market: { select: { symbol: true, baseToken: true } },
      maker_order: { select: { orderSide: true, orderType: true } },
      taker_order: { select: { orderSide: true, orderType: true } },
    },
    orderBy: { createdAt: "desc" },
    take: TRADE_HISTORY_LIMIT,
  });

  const tradeHistory = fills.map((f) => {
    const isTaker = f.taker_id === userId;
    const orderInfo = isTaker ? f.taker_order : f.maker_order;

    return {
      id: f.id,
      marketId: f.marketId,
      symbol: f.market?.symbol || "",
      baseToken: f.market?.baseToken || "",
      side: orderInfo?.orderSide || "BID",
      role: isTaker ? "TAKER" : "MAKER",
      orderType: orderInfo?.orderType || "LIMIT",
      price: f.price,
      qty: f.qty,
      fee: isTaker ? f.takerFee : f.makerFee,
      createdAt: f.createdAt,
    };
  });

  return res.status(200).json({ status: "SUCCESS", data: tradeHistory });
});
