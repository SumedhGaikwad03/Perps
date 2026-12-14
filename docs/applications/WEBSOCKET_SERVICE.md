# WebSocket Service (`apps/ws`)

The **WebSocket Service** is a stateless real-time event distribution gateway built on Bun's native WebSocket server (`Bun.serve`). It acts purely as a Redis Pub/Sub → WebSocket fan-out layer; initial state snapshots (`GET /api/v1/market/depth`, `GET /api/v1/user/live`) are served by `apps/backend`.

---

## 1. Responsibilities & Module Structure

### Core Responsibilities:
1. **Startup Global Pub/Sub Registration** ([src/pubsub.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/pubsub.ts)): Subscribes once on startup to `MARKET_PUBSUB_PATTERNS` (`pub:depth:*`, `pub:trades:*`, `pub:markPrice:*`) and `USER_PUBSUB_PATTERN` (`pub:user:*`) from [packages/common/ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts) before accepting socket traffic, eliminating per-client subscribe/unsubscribe race conditions.
2. **Single Redis Pub/Sub Client** ([src/redis.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/redis.ts)):
   - `subscriber`: Dedicated Redis connection locked in Pub/Sub mode (`pSubscribe`). Zero Redis Hash queries (`hGet`/`hGetAll`), keeping the gateway resilient under reconnect storms.
3. **Dual-Path Authentication** ([index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/index.ts), [src/handlers.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/handlers.ts)):
   - Handshake URL query authentication: `ws://localhost:3001?token=<JWT>`.
   - In-socket authentication: `{ action: "auth", token: "<JWT>" }`.
4. **Channel Multiplexing & Registries** ([src/registries.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/registries.ts)):
   - `channelSubscribers`: `Map<string, Set<ServerWebSocket<SocketData>>>` for public feeds (`depth:<target>`, `trades:<target>`, `markPrice:<target>`).
   - `userSockets`: `Map<string, Set<ServerWebSocket<SocketData>>>` for private user streams (`userId`).
   - Skips JSON parsing when a channel has no active listeners and serializes `{ channel, data }` once per fan-out batch.
5. **Heartbeat Protocol**: Responds to `{ action: "ping" }` with `{ type: "pong" }`.

### Source File Structure:
```text
apps/ws/
├── index.ts              # Startup orchestration (Redis connect, pSubscribe, Bun.serve lifecycle)
├── package.json          # Dependencies (common, redis, jsonwebtoken)
├── tsconfig.json         # Bun TypeScript configuration
├── README.md             # Quickstart notes
└── src/
    ├── config.ts         # PORT (3001) and JWT_SECRET
    ├── handlers.ts       # Client message handling (ping, auth, subscribe, unsubscribe)
    ├── pubsub.ts         # Startup Redis pattern subscriptions -> broadcast routing
    ├── redis.ts          # Dedicated Redis subscriber client
    ├── registries.ts     # In-memory channelSubscribers / userSockets maps & send helpers
    └── types.ts          # SocketData & re-exported common WS protocol types
```

---

## 2. Shared Contract (`packages/common`)

All channel names, Redis Pub/Sub patterns, client commands, and server message types live in [packages/common/ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts):

- **Channel Helpers**: `wsChannels`, `redisPubChannels`, `MARKET_PUBSUB_PATTERNS`, `USER_PUBSUB_PATTERN`
- **Message Unions**: `WsClientMessage`, `WsServerMessage` (`WsControlMessage | WsMarketMessage | WsUserMessage`)
- **Type Guards**: `isControlMessage`, `isDepthMessage`, `isTradesMessage`, `isMarkPriceMessage`, `isUserMessage`

---

## 3. Startup & Message Flow

```text
Startup (index.ts)
  ├─► connectRedis()         ──► connects subscriber (Pub/Sub only)
  ├─► startRedisPubSub()     ──► pSubscribe(MARKET_PUBSUB_PATTERNS) + pSubscribe(USER_PUBSUB_PATTERN)
  └─► Bun.serve({ port })    ──► accepts WebSocket upgrades

Client Connection & Live Fan-out
  ├─► fetch()                ──► optional ?token= JWT check, upgrades to WebSocket with SocketData
  ├─► open(ws)               ──► if authed: addUserSocket(); sends { type: "connected", id }
  ├─► message(ws, raw)       ──► handleWsMessage(): ping | auth | subscribe | unsubscribe
  ├─► Redis pmessage arrives ──► pubsub.ts strips "pub:" / "pub:user:" ──► broadcastForChannel / broadcastForUser
  └─► close(ws)              ──► removes ws from channelSubscribers (all ws.data.subscriptions) & userSockets
```

---

## 4. In-Memory Connection Registries

File: [apps/ws/src/registries.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/registries.ts)

```typescript
export interface SocketData {
  id: string;                 // UUID assigned on upgrade
  userId?: string;            // Decoded userId if authenticated
  subscriptions: Set<string>; // Public channels subscribed to by this socket
}

// Public market feed channel ("depth:BTC_USD_PERP") -> Set of subscribed WebSockets
export const channelSubscribers = new Map<string, Set<ServerWebSocket<SocketData>>>();

// Authenticated userId -> Set of sockets belonging to that user (supports multiple tabs/bots)
export const userSockets = new Map<string, Set<ServerWebSocket<SocketData>>>();
```

---

## 5. Disconnection Cleanup

When a WebSocket disconnects (`close(ws)` in [apps/ws/index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/index.ts)):
1. Iterates over `ws.data.subscriptions` and calls `removeChannelSubscriber(ch, ws)`, deleting the channel `Set` when empty.
2. If `ws.data.userId` is set, calls `removeUserSocket(ws.data.userId, ws)`, deleting the `userId` entry when no sockets remain.
