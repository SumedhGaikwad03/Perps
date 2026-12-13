// main entrypoint for the websocket gateway: wires startup redis pubsub and bun websocket server
import jwt, { type JwtPayload } from "jsonwebtoken";
import { JWT_SECRET, PORT } from "./src/config";
import type { SocketData } from "./src/types";
import { connectRedis } from "./src/redis";
import { startRedisPubSub } from "./src/pubsub";
import {
  addUserSocket,
  removeChannelSubscriber,
  removeUserSocket,
  sendJson,
} from "./src/registries";
import { sendUserSnapshot } from "./src/snapshots";
import { handleWsMessage } from "./src/handlers";

await connectRedis();
await startRedisPubSub();

Bun.serve<SocketData>({
  port: PORT,
  fetch(req, server) {
    // extract optional jwt from handshake query (?token=...) so authenticated clients hydrate on open
    const url = new URL(req.url);
    const token = url.searchParams.get("token");
    let userId: string | undefined;

    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
        if (typeof decoded.userId === "string" && decoded.userId) {
          userId = decoded.userId;
        }
      } catch {}
    }

    const upgraded = server.upgrade(req, {
      data: {
        id: crypto.randomUUID(),
        userId,
        subscriptions: new Set<string>(),
      },
    });

    return upgraded
      ? undefined
      : new Response("WebSocket upgrade failed", { status: 404 });
  },

  websocket: {
    open(ws) {
      // if authenticated via handshake token, register socket and push initial user snapshot
      if (ws.data.userId) {
        addUserSocket(ws.data.userId, ws);
        sendUserSnapshot(ws, ws.data.userId).catch(() => {});
      }

      sendJson(ws, { type: "connected", id: ws.data.id });
    },

    async message(ws, message) {
      await handleWsMessage(ws, message);
    },

    close(ws) {
      // clean up this socket from every public channel and user set so closed connections never leak
      for (const ch of Array.from(ws.data.subscriptions)) {
        removeChannelSubscriber(ch, ws);
      }

      if (ws.data.userId) {
        removeUserSocket(ws.data.userId, ws);
      }
    },
  },
});

console.log(`ws gateway listening on ws://localhost:${PORT}`);
