import { prisma } from "db";
import { Router } from "express";
import {
  REDIS_HASH_DATA_FIELD,
  getErrorMessage,
  redisHashKeys,
} from "common";
import { authmiddleware } from "../middleWare/authMiddleware";
import { redisClient, safeJsonParse } from "../redis";
import { sendError } from "../validation";

interface LiveOpenOrderRecord {
  status?: string;
  qty?: string;
  filledQty?: string;
  [key: string]: unknown;
}

export const userRouter = Router();

// we have to fectech the real time data of the engine here under the live endpoint

userRouter.get("/live", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId!;

    // we have extracted the user id now
    // time to get balns and postion form the engine now

    const [rawBalances, rawPositions, rawOpenOrders] = await Promise.all([
      // the key here is balances and then the key here is the data endpoint now
      redisClient.hGet(redisHashKeys.userBalances(userId), REDIS_HASH_DATA_FIELD),
      // this line here is used to take an object with us to the for all the postion the user has
      redisClient.hGetAll(redisHashKeys.userPositions(userId)),
      redisClient.hGetAll(redisHashKeys.userOpenOrders(userId)),
    ]);

    // we now have raw balances and raw postions with the poen orders here

    const openOrders = rawOpenOrders
      ? Object.values(rawOpenOrders)
          .map((openString) => safeJsonParse<LiveOpenOrderRecord>(openString))
          .filter((o): o is LiveOpenOrderRecord => {
            if (!o) return false;
            if (o.status === "FILLED" || o.status === "CANCELLED") return false;
            const q = parseFloat(o.qty || "0");
            const f = parseFloat(o.filledQty || "0");
            if (q > 0 && f >= q) return false;
            return true;
          })
      : [];

    const balances =
      safeJsonParse<{ available_bal: string; locked_bal: string }>(rawBalances) ?? {
        available_bal: "0",
        locked_bal: "0",
      };

    const postions = rawPositions
      ? Object.values(rawPositions)
          .map((posStr) => safeJsonParse<Record<string, unknown>>(posStr))
          .filter((pos): pos is Record<string, unknown> => pos !== null)
      : [];

    return res.status(200).json({
      message: "The postions and balances for the user is as follows bro",
      status: "SUCESSS",
      data: {
        postions,
        balances,
        openOrders,
      },
    });
  } catch (error: unknown) {
    return sendError(
      res,
      500,
      "Failed to fetch live user state",
      getErrorMessage(error),
    );
  }
});

// these are all the orders that are useful to the user as to use as in endpoint
// this endpoint does not need to be in the engine as this can be done by in normal time mostly

userRouter.get("/Account", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId!;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        createdAt: true,
        wallet: true,
      },
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({ status: "SUCCESS", data: user });
  } catch (error) {
    return res.status(500).json({ message: "Internal server error", error: String(error) });
  }
});

userRouter.get("/wallet", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId!;

    // we have to find to the request of the wallet of the user

    const wallet = await prisma.wallet.findUnique({
      where: { userId: userId },
    });

    // this endpoint will fetch the user wallet in the in the schema

    if (!wallet) {
      return res
        .status(404)
        .json({ message: "The wallet is not  there brooo" });
    }

    // rendendr  logic

    return res.status(200).json({ status: "SUCCESS", data: wallet });
  } catch (error) {
    res.status(500).json({ message: "The wallet was not found bro " });
  }
});

userRouter.get("/Positions", authmiddleware, async (req, res) => {
  //i think the postion should be in the engine itself as we should not give false data to the user
  // this is last recorded postion in the engine
  // this should not be shown in the backend endpoint as this is the data that is highly volatile now
  try {
    const userId = req.userId!;
    //const marketId  = req.body;
    // as we want to find all the positions in the market for this key
    const lastKnowPosition = await prisma.position.findMany({
      where: { userId },
    });
    return res.status(200).json({ status: "SUCCESS", data: lastKnowPosition });
  } catch (error) {
    res
      .status(500)
      .json({ message: "There has been an error in the internal system bro " });
  }
});

userRouter.get("/openOrders", authmiddleware, async (req, res) => {
  // this is also highly volatile data in the system we should show this in the main frame itself not here

  try {
    const userId = req.userId!;
    const rawOrders = await redisClient.hGetAll(redisHashKeys.userOpenOrders(userId));
    const openOrders = rawOrders
      ? Object.values(rawOrders)
          .map((s) => safeJsonParse<LiveOpenOrderRecord>(s))
          .filter((o): o is LiveOpenOrderRecord => o !== null)
      : [];
    return res.status(200).json({ status: "SUCCESS", data: openOrders });
  } catch (error: unknown) {
    return sendError(res, 500, "Error fetching open orders", getErrorMessage(error));
  }
});

userRouter.get("/orderHistory", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId!;

    const orderHistory = await prisma.order.findMany({
      where: { userId, status: { in: ["FILLED", "CANCELLED"] } },
      orderBy: { createdAt: "desc" },
    });
    return res.status(200).json({ status: "SUCCESS", data: orderHistory });
  } catch (error: unknown) {
    return sendError(
      res,
      500,
      "Failed to fetch order history",
      getErrorMessage(error),
    );
  }
});

// fetch past matched fills for this user from postgres so we dont bloat redis with old history bro
userRouter.get("/tradeHistory", authmiddleware, async (req, res) => {
  try {
    const userId = req.userId!;

    // pull the latest 50 fills where this user was either the maker or the taker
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
      take: 50,
    });

    // shape each fill based on whether the user took or made liquidity on that trade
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
  } catch (error) {
    return res.status(500).json({ message: "Failed to fetch trade history bro" });
  }
});
