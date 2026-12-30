# WebSocket Service (`apps/ws`)

The **WebSocket Service** is a stateless real-time event distribution gateway built on Bun's native WebSocket server (`Bun.serve`). It acts purely as a Redis Pub/Sub $\to$ WebSocket fan-out layer; initial state snapshots (`GET /api/v1/market/depth`, `GET /api/v1/user/live`) are served by `apps/backend`.

---

## 1. Responsibilities & Module Structure

### Core Responsibilities:
1. **Startup Global Pub/Sub Registration** ([src/redis.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/redis.ts)): Maintains a dedicated Redis Pub/Sub connection (`subscriber`) locked in `pSubscribe` mode (`pub:depth:*`, `pub:trades:*`, `pub:markPrice:*`, `pub:user:*`) registered once on startup before accepting socket traffic, eliminating per-client subscribe/unsubscribe race conditions. Zero Redis Hash queries (`hGet`/`hGetAll`) keep the gateway resilient under reconnect storms.
2. **Dual-Path Authentication** ([src/config.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/config.ts), [index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/index.ts), [src/handlers.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/handlers.ts)):
   - Handshake URL query authentication: `ws://localhost:3001?token=<JWT>`.
   - In-socket authentication: `{ action: "auth", token: "<JWT>" }`.
   - Shared `verifyUserToken()` validator handles both paths consistently.
3. **Channel Multiplexing & Registries** ([src/registries.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/registries.ts), [src/handlers.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/handlers.ts)):
   - `channelSubscribers`: `Map<string, Set<ServerWebSocket<SocketData>>>` for validated public feeds (`depth:<symbol>`, `trades:<symbol>`, `markPrice:<symbol|baseToken>` matching `MARKET_FEED_PREFIXES`).
   - `userSockets`: `Map<string, Set<ServerWebSocket<SocketData>>>` for private user streams (`userId`).
   - Skips JSON parsing when a channel has no active listeners and serializes `{ channel, data }` once per fan-out batch.
4. **Heartbeat Protocol**: Responds to `{ action: "ping" }` with `{ type: "pong" }`.

### Source File Structure:
```text
apps/ws/
├── index.ts              # Startup validation, Bun.serve lifecycle, graceful SIGINT/SIGTERM shutdown
├── package.json          # Dependencies (common, redis, jsonwebtoken) & check/lint/test scripts
├── tsconfig.json         # Clean Bun TypeScript configuration
├── README.md             # Quickstart & standalone .env instructions
├── src/
│   ├── config.ts         # PORT (3001), getJwtSecret(), and shared verifyUserToken()
│   ├── handlers.ts       # Safe JSON parsing & ping, auth, validated subscribe/unsubscribe commands
│   ├── redis.ts          # Dedicated Redis subscriber client, pSubscribe wiring, and closeRedis()
│   └── registries.ts     # SocketData, channelSubscribers/userSockets maps, cleanup & broadcast helpers
└── tests/
    └── ws.test.ts        # Unit tests for handlers, auth switching, channel validation, and disconnect cleanup
```

---

## 2. Shared Contract (`packages/common`)

All channel names, Redis Pub/Sub patterns, client commands, and server message types live in [packages/common/ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts):

- **Channel Helpers**: `MARKET_FEED_PREFIXES`, `wsChannels`, `redisPubChannels`, `MARKET_PUBSUB_PATTERNS`, `USER_PUBSUB_PATTERN`
- **Message Unions**: `WsClientMessage`, `WsServerMessage` (`WsControlMessage | WsMarketMessage | WsUserMessage`)
- **Type Guards**: `isControlMessage`, `isDepthMessage`, `isTradesMessage`, `isMarkPriceMessage`, `isUserMessage`

---

## 3. Startup & Message Flow

```text
Startup (index.ts)
  ├─► getJwtSecret()         ──► fails fast if JWT_SECRET is missing
  ├─► connectRedisPubSub()   ──► connects subscriber & pSubscribes to market + user patterns
  └─► Bun.serve({ port })    ──► accepts WebSocket upgrades (graceful stop on SIGINT/SIGTERM)

Client Connection & Live Fan-out
  ├─► fetch()                ──► optional ?token= JWT check via verifyUserToken(), upgrades with SocketData
  ├─► open(ws)               ──► if authed: addUserSocket(); sends { type: "connected", id }
  ├─► message(ws, raw)       ──► handleWsMessage(): null-safe JSON parse -> ping | auth | subscribe | unsubscribe
  ├─► Redis pmessage arrives ──► src/redis.ts strips "pub:" / "pub:user:" ──► broadcastForChannel / broadcastForUser
  └─► close(ws)              ──► clearSocketSubscriptions(ws) removes channelSubscribers & userSockets entries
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

When a WebSocket disconnects (`close(ws)` in [apps/ws/index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/index.ts)), `clearSocketSubscriptions(ws)` in [apps/ws/src/registries.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/src/registries.ts):
1. Iterates over `ws.data.subscriptions` and calls `removeChannelSubscriber(ch, ws)`, deleting the channel `Set` when empty.
2. If `ws.data.userId` is set, calls `removeUserSocket(ws.data.userId, ws)` and clears `ws.data.userId`, deleting the `userId` entry when no sockets remain.
