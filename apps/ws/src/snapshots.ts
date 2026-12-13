import type { ServerWebSocket } from "bun";
import { redisReader } from "./redis";
import { sendJson } from "./registries";
import type { SocketData } from "./types";

function safeJsonParse<T = any>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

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

    const balances =
      (rawBalances ? safeJsonParse(rawBalances) : null) ?? {
        available_bal: "0",
        locked_bal: "0",
      };

    const positions = rawPositions
      ? Object.values(rawPositions)
          .map((s) => safeJsonParse(s))
          .filter((p): p is NonNullable<typeof p> => p !== null)
      : [];

    const openOrders = rawOpenOrders
      ? Object.values(rawOpenOrders)
          .map((s) => safeJsonParse(s))
          .filter((o) => {
            if (!o) return false;
            if (o.status === "FILLED" || o.status === "CANCELLED") return false;
            const q = parseFloat(o.qty || "0");
            const f = parseFloat(o.filledQty || "0");
            if (q > 0 && f >= q) return false;
            return true;
          })
      : [];

    sendJson(ws, {
      channel: userId,
      data: {
        eventType: "USER_SNAPSHOT",
        balances,
        positions,
        openOrders,
      },
    });
  } catch (err) {
    console.error(`[WS] Failed to send initial USER_SNAPSHOT for ${userId}:`, err);
  }
}

// send cached depth or markPrice immediately on subscribe so quiet markets are not blank on connect
export async function sendCachedChannelSnapshot(
  ws: ServerWebSocket<SocketData>,
  channel: string,
): Promise<void> {
  try {
    if (channel.startsWith("depth:")) {
      const target = channel.slice("depth:".length);
      const cached = await redisReader.hGet(`market:${target}:depth`, "data");
      const parsed = cached ? safeJsonParse(cached) : null;
      if (parsed) {
        sendJson(ws, { channel, data: parsed });
      }
      return;
    }

    if (channel.startsWith("markPrice:")) {
      const target = channel.slice("markPrice:".length);
      const cached =
        (await redisReader.hGet(`market:${target}:markPrice`, "data")) ||
        (await redisReader.hGet("market:markPrices", target));
      if (cached) {
        sendJson(ws, {
          channel,
          data: { markPrice: cached, symbol: target },
        });
      }
    }
  } catch (err) {
    console.error(`[WS] Failed to send cached snapshot for ${channel}:`, err);
  }
}
