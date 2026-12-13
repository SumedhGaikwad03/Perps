import type { ServerWebSocket } from "bun";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { JWT_SECRET } from "./config";
import type { SocketData } from "./types";
import {
  addChannelSubscriber,
  addUserSocket,
  removeChannelSubscriber,
} from "./registries";
import { ensureRedisSubscription, unsubscribeRedisChannel } from "./pubsub";
import { sendCachedChannelSnapshot, sendUserSnapshot } from "./snapshots";

// handle heartbeat ping, in-socket jwt auth, and channel subscribe/unsubscribe commands from a client
export async function handleWsMessage(
  ws: ServerWebSocket<SocketData>,
  rawMessage: string | Buffer,
): Promise<void> {
  try {
    const data = JSON.parse(rawMessage.toString());

    // keepalive heartbeat check
    if (data.action === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    // in-socket auth upgrades an already-open anonymous socket (or switches user after reconnect/login)
    if (data.action === "auth" && data.token) {
      try {
        const decoded = jwt.verify(data.token, JWT_SECRET) as JwtPayload;
        const userId = decoded.userId;
        if (!userId || typeof userId !== "string") {
          ws.send(JSON.stringify({ type: "error", message: "token not valid" }));
          return;
        }

        addUserSocket(userId, ws);
        ws.send(JSON.stringify({ type: "authenticated", userId }));
        await sendUserSnapshot(ws, userId);
      } catch {
        ws.send(JSON.stringify({ type: "error", message: "token not valid" }));
      }
      return;
    }

    // subscribe this socket to one or more public channels and push cached snapshots immediately
    if (data.action === "subscribe" && Array.isArray(data.channels)) {
      for (const ch of data.channels) {
        if (typeof ch !== "string" || !ch) continue;
        await ensureRedisSubscription(ch);
        addChannelSubscriber(ch, ws);
        await sendCachedChannelSnapshot(ws, ch);
      }
      ws.send(JSON.stringify({ type: "subscribed", channels: data.channels }));
      return;
    }

    // remove this socket from requested channels and drop empty redis subscriptions
    if (data.action === "unsubscribe" && Array.isArray(data.channels)) {
      for (const ch of data.channels) {
        if (typeof ch !== "string" || !ch) continue;
        const isChannelEmpty = removeChannelSubscriber(ch, ws);
        if (isChannelEmpty) {
          await unsubscribeRedisChannel(ch);
        }
      }
      ws.send(JSON.stringify({ type: "unsubscribe", channels: data.channels }));
      return;
    }
  } catch {
    ws.send(JSON.stringify({ type: "error", message: "invalid data format" }));
  }
}
