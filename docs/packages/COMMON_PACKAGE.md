# Common Package (`packages/common`)

Root barrel: [packages/common/index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/index.ts)

The `packages/common` package is a modular internal TypeScript library split into focused subpath modules so frontend, backend, WebSocket, matching engine, and DB persistence processes import only the contracts belonging to their trust boundary.

---

## 1. Subpath Modules & Type Definitions

### 1. Math & Error Utilities (`common/decimal`, `common/errors`)
- [decimal.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/decimal.ts): `Decimal`, `safeDecimal`, `toDecimalOrZero`, `clampZero`
- [errors.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/errors.ts): `getErrorMessage`

### 2. Core Trading Domain (`common/trading`)
[trading.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/trading.ts):
```typescript
export type orderSide = "BID" | "ASK";
export type TimeInForce = "GTC" | "FOK" | "IOC";
export type OrderType = "LIMIT" | "MARKET";

export const SUPPORTED_BASE_TOKEN = ["BTC", "SOL", "ETH"] as const;
export type BaseToken = typeof SUPPORTED_BASE_TOKEN[number];
export const MAX_LEVERAGE = 20 as const;
export const DEFAULT_MMR = 0.025 as const;
export const INSURANCE_FUND_USER_ID = "exchange_insurance_fund" as const;
```
Also exports `Tradefill`, `CANDLE_INTERVAL_SECONDS`, `CandleInterval`, and `CandleBar` shared across engine fills, backend candle endpoints, and frontend charts/WS payloads.

### 3. Matching Engine Commands & Replies (`common/engine`)
[engine.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/engine.ts):
- `toEngine`: `ON_RAMP`, `OFF_RAMP`, `CREATE_ORDER`, `CANCEL_ORDER`, `EXIT_POSITION`, `CREATE_MARKET`, internal stream drivers (`MARK_PRICE_UPDATE`, `FUNDING_SAMPLE`, `SETTLE_FUNDING`), and `PURGE_DEMO_USER` (`PurgeDemoUserCommand` from `common/demo`).
- `EngineResponsePayload`: `{ loopbackId, status: "SUCCESS" | "REJECTED", data?, error? }`.

### 4. Persistence Event Union (`common/db-events`)
[db-events.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/db-events.ts):
```typescript
export interface DbEventPayloadMap {
  TRADE_EXECUTED: TradeExecutedPayload;
  ORDER_CANCELLED: OrderCancelledPayload;
  POSITION_LIQUIDATED: PositionLiquidatedPayload;
  POSITION_BANKRUPT: PositionBankruptPayload;
  ORDER_ACCEPTED: OrderAcceptedPayload;
  POSITION_UPDATED: PositionUpdatePayload;
  WALLET_UPDATE: WalletTransactionPayload;
  DEMO_USER_PURGED: DemoUserPurgedPayload;
}

export type dbEvent = keyof DbEventPayloadMap;
```

### 5. WebSocket Protocol & Redis Keys (`common/ws`, `common/redis`)
- **Browser-safe WS protocol ([ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts)):** `MARKET_FEED_PREFIXES`, `wsChannels`, `WsClientMessage` (`ping`, `auth`, `subscribe`, `unsubscribe`), `WsServerMessage` (`WsControlMessage | WsMarketMessage | WsUserMessage`), `DepthSnapshotPayload`, `TradeTapePayload`, `MarkPricePayload`, `UserSnapshotPayload`, `UserOpenOrderSnapshot`, `UserOrderUpdatePayload`, `UserOrderCancelledPayload`, and type guards (`isControlMessage`, `isDepthMessage`, `isTradesMessage`, `isMarkPriceMessage`, `isUserMessage`).
- **Server-only Redis keys ([redis.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/redis.ts)):** `REDIS_HASH_DATA_FIELD`, `MARKET_PUBSUB_PATTERNS`, `USER_PUBSUB_PATTERN`, `redisPubChannels`, `redisHashKeys`.

### 6. Demo & Rate-Limit Primitives (`common/demo`, `common/rate-limit`)
- [demo.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/demo.ts): `DEMO_*` constants, `isDemoUsername`, `PurgeDemoUserCommand`, `DemoUserPurgedPayload`.
- [rateLimit.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/rateLimit.ts): `MM_USER_ID`, `TAKER_USER_ID`, `EXEMPT_BOT_USER_IDS`, `isExemptBotUser`, `isRateLimitEnabled`, `normalizeIp`, `stepTokenBucket`.

---

## 2. Package Usage Across Monorepo

| Application / Package | Imports from `common/*` | Purpose |
| :--- | :--- | :--- |
| `apps/backend` | `decimal`, `trading`, `engine`, `redis`, `ws`, `demo`, `rate-limit` | HTTP input validation, engine RPC commands, Redis mirror reads, demo lifecycle, rate limits. |
| `apps/engine` | `common` (full engine/persistence/mirror suite) | Consuming `toEngine` commands, updating Redis hashes, publishing WS & DB persistence events. |
| `apps/ws` | `ws`, `redis`, `rate-limit` | Subscribing to Redis Pub/Sub, enforcing socket limits, validating WS client/server frames. |
| `apps/db-events` | `db-events`, `decimal`, `trading`, `demo`, `errors` | Consuming `DbEventMessage` batches and persisting Postgres mutations. |
| `apps/web` | `decimal`, `trading`, `ws`, `demo` | Browser UI calculations, order forms, chart formatting, and WebSocket store updates (no server/Redis/DB contracts). |
| `apps/bots` | `decimal`, `errors`, `ws`, `rate-limit` | Reading mark/order feeds, signing bot requests, and managing market-maker/taker loops. |
