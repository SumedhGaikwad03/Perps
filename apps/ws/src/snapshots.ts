import type { ServerWebSocket } from "bun";
import {
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  wsChannels,
  type DepthSnapshotPayload,
  type UserBalanceSnapshot,
  type UserOpenOrderSnapshot,
  type UserPositionSnapshot,
} from "common";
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
      redisReader.hGet(redisHashKeys.userBalances(userId), REDIS_HASH_DATA_FIELD),
      redisReader.hGetAll(redisHashKeys.userPositions(userId)),
      redisReader.hGetAll(redisHashKeys.userOpenOrders(userId)),
    ]);

    const balances: UserBalanceSnapshot =
      (rawBalances ? safeJsonParse<UserBalanceSnapshot>(rawBalances) : null) ?? {
        available_bal: "0",
        locked_bal: "0",
      };

    const positions: UserPositionSnapshot[] = rawPositions
      ? Object.values(rawPositions)
          .map((s) => safeJsonParse<UserPositionSnapshot>(s))
          .filter((p): p is UserPositionSnapshot => p !== null)
      : [];

    const openOrders: UserOpenOrderSnapshot[] = rawOpenOrders
      ? Object.values(rawOpenOrders)
          .map((s) => safeJsonParse<UserOpenOrderSnapshot>(s))
          .filter((o): o is UserOpenOrderSnapshot => {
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
      const cached = await redisReader.hGet(
        redisHashKeys.marketDepth(target),
        REDIS_HASH_DATA_FIELD,
      );
      const parsed = cached ? safeJsonParse<DepthSnapshotPayload>(cached) : null;
      if (parsed) {
        sendJson(ws, { channel: wsChannels.depth(target), data: parsed });
      }
      return;
    }

    if (channel.startsWith("markPrice:")) {
      const target = channel.slice("markPrice:".length);
      const cached =
        (await redisReader.hGet(
          redisHashKeys.marketMarkPrice(target),
          REDIS_HASH_DATA_FIELD,
        )) || (await redisReader.hGet(redisHashKeys.marketMarkPrices, target));
      if (cached) {
        sendJson(ws, {
          channel: wsChannels.markPrice(target),
          data: { markPrice: cached, symbol: target },
        });
      }
    }
  } catch (err) {
    console.error(`[WS] Failed to send cached snapshot for ${channel}:`, err);
  }
}
