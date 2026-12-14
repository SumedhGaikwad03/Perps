# WebSocket Service (`apps/ws`)

The **WebSocket Service** is a stateless real-time event distribution gateway running on Bun's native WebSocket engine. It bridges internal Redis Pub/Sub topics to connected browsers.

For complete protocol details, see [apps/ws Documentation](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/applications/WEBSOCKET_SERVICE.md) and [WebSocket API Specification](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/api/WEBSOCKET_API.md).

---

## Key Features

- **Sub-Millisecond Fanout**: Direct mapping from Redis Pub/Sub channels to Bun `ServerWebSocket` instances.
- **Dual Authentication**: Authenticate via URL query parameter (`?token=...`) or in-socket message (`{ action: "auth", token: "..." }`).
- **Stateless Pub/Sub Gateway**: Dedicated Redis Pub/Sub fan-out only (`apps/backend` REST endpoints serve initial `/market/depth` and `/user/live` snapshots).
- **Shared Protocol Contract**: All channel helpers, Redis Pub/Sub patterns, and inbound/outbound message types are defined in [packages/common/ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts), with subscriptions validated against `MARKET_FEED_PREFIXES` (`depth:`, `trades:`, `markPrice:`).
- **Private User Multiplexing**: Subscribes to `pub:user:*` pattern and routes personal events (`ORDER_UPDATE`, `ORDER_CANCELLED`, `USER_SNAPSHOT`) only to verified sockets belonging to that user ID.
- **Heartbeat**: `{ action: "ping" }` $\to$ `{ type: "pong" }`.

---

## Running the Service

`JWT_SECRET` lives in the monorepo root `.env` (`Perps/.env`), so standalone runs from `apps/ws/` should load it explicitly (when using `bun run start` from `Perps/`, env vars are inherited automatically):

```bash
# Install dependencies
bun install

# Run WebSocket gateway standalone (Port 3001)
bun --env-file=../../.env run index.ts

# Unit tests
bun test

# Type check & lint
bun run typecheck
bun run lint
```
