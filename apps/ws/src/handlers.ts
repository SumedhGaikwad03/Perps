import type { ServerWebSocket } from "bun";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { JWT_SECRET } from "./config";
import type { ClientMessage, SocketData } from "./types";
import {
  addChannelSubscriber,
  addUserSocket,
  removeChannelSubscriber,
  sendJson,
} from "./registries";
import { sendCachedChannelSnapshot, sendUserSnapshot } from "./snapshots";

function extractValidChannels(channels: unknown[]): string[] {
  return channels.filter(
    (ch): ch is string => typeof ch === "string" && ch.length > 0,
  );
}

// handle heartbeat ping, in-socket jwt auth, and channel subscribe/unsubscribe commands from a client
export async function handleWsMessage(
  ws: ServerWebSocket<SocketData>,
  rawMessage: string | Buffer,
): Promise<void> {
  let data: Partial<ClientMessage>;
  try {
    data = JSON.parse(rawMessage.toString()) as Partial<ClientMessage>;
  } catch {
    sendJson(ws, { type: "error", message: "invalid data format" });
    return;
  }

  // keepalive heartbeat check
  if (data.action === "ping") {
    sendJson(ws, { type: "pong" });
    return;
  }

  // in-socket auth upgrades an already-open anonymous socket (or switches user after reconnect/login)
  if (data.action === "auth") {
    if (typeof data.token !== "string" || !data.token) {
      sendJson(ws, { type: "error", message: "token not valid" });
      return;
    }

    try {
      const decoded = jwt.verify(data.token, JWT_SECRET) as JwtPayload;
      const userId = decoded.userId;
      if (!userId || typeof userId !== "string") {
        sendJson(ws, { type: "error", message: "token not valid" });
        return;
      }

      addUserSocket(userId, ws);
      sendJson(ws, { type: "authenticated", userId });
      await sendUserSnapshot(ws, userId);
    } catch {
      sendJson(ws, { type: "error", message: "token not valid" });
    }
    return;
  }

  // register this socket on each requested channel and send cached snapshots in parallel so quiet markets load fast
  if (data.action === "subscribe" && Array.isArray(data.channels)) {
    const validChannels = extractValidChannels(data.channels);

    for (const ch of validChannels) {
      addChannelSubscriber(ch, ws);
    }

    await Promise.all(
      validChannels.map((ch) => sendCachedChannelSnapshot(ws, ch)),
    );

    sendJson(ws, { type: "subscribed", channels: validChannels });
    return;
  }

  // remove this socket from requested channels (redis stays subscribed globally at startup)
  if (data.action === "unsubscribe" && Array.isArray(data.channels)) {
    const validChannels = extractValidChannels(data.channels);

    for (const ch of validChannels) {
      removeChannelSubscriber(ch, ws);
    }

    sendJson(ws, { type: "unsubscribe", channels: validChannels });
    return;
  }

  sendJson(ws, { type: "error", message: "unsupported action" });
}
