# Common Domain Package (`packages/common`)

The `packages/common` package is an internal TypeScript library housing the shared domain types, decimal helpers, Redis/WS channel contracts, and message payloads across the Perps monorepo.

For complete type reference, see [Common Package Documentation](../../docs/packages/COMMON_PACKAGE.md).

---

## Modular Subpath Exports

Prefer narrow subpaths over the root barrel so browser UI (`apps/web`), HTTP API (`apps/backend`), WebSocket gateway (`apps/ws`), and DB worker (`apps/db-events`) import only the contracts they own:

| Subpath | Module | Exports & Purpose |
| :--- | :--- | :--- |
| `common/decimal` | `decimal.ts` | `Decimal`, `safeDecimal`, `toDecimalOrZero`, `clampZero` |
| `common/errors` | `errors.ts` | `getErrorMessage` |
| `common/trading` | `trading.ts` | `orderSide`, `OrderType`, `TimeInForce`, `SUPPORTED_BASE_TOKEN`, `BaseToken`, `MAX_LEVERAGE`, `DEFAULT_MMR`, `CANDLE_INTERVAL_SECONDS`, `CandleInterval`, `CandleBar`, `INSURANCE_FUND_USER_ID`, `Tradefill` |
| `common/demo` | `demo.ts` | `DEMO_*`, `isDemoUsername`, `PurgeDemoUserCommand`, `DemoUserPurgedPayload` |
| `common/engine` | `engine.ts` | `toEngine` (`ON_RAMP`, `OFF_RAMP`, `CREATE_ORDER`, `CANCEL_ORDER`, `EXIT_POSITION`, `CREATE_MARKET`, `MARK_PRICE_UPDATE`, `FUNDING_SAMPLE`, `SETTLE_FUNDING`, `PURGE_DEMO_USER`), `EngineResponseStatus`, `EngineResponsePayload` |
| `common/db-events` | `db-events.ts` | `DbEventPayloadMap`, `dbEvent`, `DbEventMessage` (`TRADE_EXECUTED`, `ORDER_ACCEPTED`, `ORDER_CANCELLED`, `POSITION_UPDATED`, `WALLET_UPDATE`, `POSITION_LIQUIDATED`, `POSITION_BANKRUPT`, `DEMO_USER_PURGED`) |
| `common/redis` | `redis.ts` | `REDIS_HASH_DATA_FIELD`, `MARKET_PUBSUB_PATTERNS`, `USER_PUBSUB_PATTERN`, `redisStreams`, `redisPubChannels`, `redisHashKeys` |
| `common/env` | `env.ts` | `DEFAULT_REDIS_URL`, `getRequiredEnv`, `getJwtSecret`, `getRedisUrl` *(server-only; never import into browser bundles)* |
| `common/ws` | `ws-protocol.ts` | `MARKET_FEED_PREFIXES`, `wsChannels`, `WsClientMessage`, `WsServerMessage`, `DepthSnapshotPayload`, `TradeTapePayload`, `MarkPricePayload`, `UserSnapshotPayload`, type guards |
| `common/rate-limit` | `rateLimit.ts` | `MM_USER_ID`, `TAKER_USER_ID`, `EXEMPT_BOT_USER_IDS`, `isExemptBotUser`, `isRateLimitEnabled`, `normalizeIp`, `stepTokenBucket` |
| `common` | `index.ts` | Thin root barrel re-exporting all modules above for convenience |

---

## Type Checking & Linting

```bash
bun run check-types
bun run lint
```
