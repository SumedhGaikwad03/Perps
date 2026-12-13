import type { ServerWebSocket } from "bun";
import { redisReader } from "./redis";
import type { SocketData } from "./types";

// push cached balances, positions, and open orders to an authenticated ws client so it hydrates right on connect
export async function sendUserSnapshot(
  ws: ServerWebSocket<SocketData>,
  userId: string,
): Promise<void> {
  try {
    const [rawBalances, rawPositions, rawOpenOrders] = await Promise.all([
      redisReader.hGet(`user:${userId}:balances`, "data"),
      redisReader.hGetAll(`user:${userId}:positions`),
      redisReader.hGetAll(`user:${userId}:open_orders`),
    ]);

    const balances = rawBalances
      ? JSON.parse(rawBalances)
      : { available_bal: "0", locked_bal: "0" };

    const positions = rawPositions
      ? Object.values(rawPositions).map((s) => JSON.parse(s))
      : [];

    const openOrders = rawOpenOrders
      ? Object.values(rawOpenOrders)
          .map((s) => {
            try {
              return JSON.parse(s);
            } catch {
              return null;
            }
          })
          .filter((o) => {
            if (!o) return false;
            if (o.status === "FILLED" || o.status === "CANCELLED") return false;
            const q = parseFloat(o.qty || "0");
            const f = parseFloat(o.filledQty || "0");
            if (q > 0 && f >= q) return false;
            return true;
          })
      : [];

    if (ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          channel: userId,
          data: {
            eventType: "USER_SNAPSHOT",
            balances,
            positions,
            openOrders,
          },
        }),
      );
    }
  } catch (err) {
    console.error(`[WS] Failed to send initial USER_SNAPSHOT for ${userId}:`, err);
  }
}

// send cached depth or markPrice immediately on subscribe so quiet markets are not blank on connect
export async function sendCachedChannelSnapshot(
  ws: ServerWebSocket<SocketData>,
  channel: string,
): Promise<void> {
  if (channel.startsWith("depth:")) {
    const target = channel.replace("depth:", "");
    const cached = await redisReader.hGet(`market:${target}:depth`, "data");
    if (cached && ws.readyState === 1) {
      ws.send(JSON.stringify({ channel, data: JSON.parse(cached) }));
    }
    return;
  }

  if (channel.startsWith("markPrice:")) {
    const target = channel.replace("markPrice:", "");
    const cached =
      (await redisReader.hGet(`market:${target}:markPrice`, "data")) ||
      (await redisReader.hGet("market:markPrices", target));
    if (cached && ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          channel,
          data: { markPrice: cached, symbol: target },
        }),
      );
    }
  }
}
