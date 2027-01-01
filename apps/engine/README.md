# Matching Engine (`apps/engine`)

The **Matching Engine** is the deterministic single-writer in-memory core of the Perps Trading Platform. It processes trading commands, market price ticks, and funding events sequentially from the `engine` Redis Stream inside `withEngineLock`.

For detailed algorithms and formulas, see [apps/engine Documentation](../../docs/applications/MATCHING_ENGINE.md) and [Trading Lifecycle](../../docs/trading/TRADING_LIFECYCLE.md).

---

## Key Features

* **Deterministic In-Memory CLOB**: Price-time priority (FIFO) `OrderBook` keyed by `marketId`, using canonicalized decimal price keys and `decimal.js` arithmetic with Cancel-Maker Self-Trade Prevention.
* **Single-Stream Execution (`engine`)**: Consumes external commands and internally enqueued Binance ticks / funding timers in one ordered stream under `engine-consumer-group`.
* **Hybrid Crash Recovery**: Restores RAM and TWAP risk state from `engine:snapshot:latest`, replays committed un-snapshotted entries silently before draining pending (`PEL`) entries, and falls back to PostgreSQL (`bootstrapEngine()`) on cold start.
* **Risk Engine & Funding**:
  - Enforces initial margin (`(qty * price) / leverage`, up to `MAX_LEVERAGE = 20`) and exact multi-level sweep estimation for `MARKET` orders.
  - Sweeps liquidations deterministically inside `MARK_PRICE_UPDATE` and `SETTLE_FUNDING` turns when `equity <= qty * markPrice * 0.025`, closing via reverse `IOC` orders and Auto-Deleveraging (ADL) fallback.
  - Samples `(perp - mark) / mark` every `10s` for bounded TWAP funding and settles every UTC hour.
* **Binance Market Price Oracle**: Persistent WebSocket stream (`wss://stream.binance.com:9443/stream`) for configured base tokens (`btcusdt`, `ethusdt`, `solusdt`).
* **Atomic State Mirroring**: Commits `"db-events"` entries and dirty user balance hashes together via `multi().exec()`, alongside debounced depth snapshots and instant `pub:user:*` / `pub:trades:*` broadcasts.

---

## Running the Engine

```bash
# Install dependencies
bun install

# Run matching engine daemon loading monorepo root .env
bun run start

# Type check, lint & unit tests
bun run typecheck
bun run lint
bun test
```
