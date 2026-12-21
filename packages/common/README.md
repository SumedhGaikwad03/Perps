# Common Domain Package (`packages/common`)

The `packages/common` package is an internal TypeScript library housing the shared domain types, decimal helpers, Redis/WS channel contracts, and message payloads across the Perps monorepo.

For complete type reference, see [Common Package Documentation](../../docs/packages/COMMON_PACKAGE.md).

---

## Key Exports

* **Domain Primitives & Helpers**: `orderSide`, `OrderType`, `TimeInForce`, `SUPPORTED_BASE_TOKEN`, `BaseToken`, `INSURANCE_FUND_USER_ID`, `MAX_LEVERAGE`, `Decimal`, `safeDecimal`, `toDecimalOrZero`, `clampZero`, `getErrorMessage`.
* **Matching Engine Commands (`toEngine`)**: Discriminated union of external commands from `apps/backend` (`CREATE_ORDER`, `CANCEL_ORDER`, `ON_RAMP`, `OFF_RAMP`, `EXIT_POSITION`, `CREATE_MARKET`) and internal deterministic stream events (`MARK_PRICE_UPDATE`, `FUNDING_SAMPLE`, `SETTLE_FUNDING`) consumed by `apps/engine`.
* **Persistence Events (`DbEventMessage`)**: Discriminated union of events sent from `apps/engine` to `apps/db-events` (`TRADE_EXECUTED`, `ORDER_ACCEPTED`, `ORDER_CANCELLED`, `POSITION_UPDATED`, `WALLET_UPDATE`, `POSITION_LIQUIDATED`, `POSITION_BANKRUPT`).
* **WebSocket & State Mirror Contracts (`ws-protocol.ts`)**: `wsChannels`, `redisPubChannels`, `redisHashKeys`, `UserOpenOrderSnapshot`, `DepthSnapshotPayload`, `TradeTapePayload`, `TradeTapeFill`, `Tradefill`, `EngineResponsePayload`.

---

## Type Checking & Linting

```bash
bun run check-types
bun run lint
```
