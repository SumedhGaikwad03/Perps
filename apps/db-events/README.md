# DB Events Worker (`apps/db-events`)

The **DB Events Worker** is an asynchronous background consumer that ingests trading and state-change events emitted by the matching engine and persists them durably into PostgreSQL using Prisma ORM.

For complete persistence patterns, see [apps/db-events Documentation](../../docs/applications/DB_EVENTS_WORKER.md) and [Data Persistence](../../docs/infrastructure/DATA_PERSISTENCE.md).

---

## Key Features

* **Decoupled Durability**: Keeps PostgreSQL latency out of the matching engine execution loop.
* **Stream Ingestion & PEL Recovery**: Consumes from Redis stream `db-events` using consumer group `db-consumer-group`, draining unacked PEL entries (`id: "0"`) on startup or after failures before resuming `id: ">"`.
* **Transactional Coalescing**: Coalesces repeated `WALLET_UPDATE` and `POSITION_UPDATED` snapshots per batch (`COUNT: 100`, `BLOCK: 2000ms`), executes structural writes and final snapshots inside one `prisma.$transaction`, and falls back to per-entry isolation for poison-pill messages without burning retries on transient DB outages.
* **Idempotent Fills & Decimal Math**: Assigns deterministic `Fill.id` values and accumulates `Order.filledQty` using `Decimal`.
* **Safe Trimming**: Trims `db-events` via `XTRIM MINID` only when the PEL is empty (`drainingPending === false`).
* **Supported Events**:
  - `TRADE_EXECUTED`: Creates new `Fill` rows idempotently and updates maker/taker `Order.filledQty` and `status`.
  - `ORDER_ACCEPTED`: Upserts resting orders (`status: "OPEN"`).
  - `ORDER_CANCELLED`: Marks orders as `CANCELLED` and clears `lockedMargin`.
  - `POSITION_UPDATED`: Upserts user positions (`size`, `entryPrice`, `leverage`, `liquidationPrice`).
  - `WALLET_UPDATE`: Upserts user wallet balances (`amountAvail`, `amountLocked`).
  - `POSITION_LIQUIDATED` & `POSITION_BANKRUPT`: Zeroes position size and cancels remaining open orders.
  - `DEMO_USER_PURGED`: Cleans up expired `demo_*` user rows/wallets/unfilled orders while preserving audit `Fill` history.

---

## Running the Worker

```bash
# Run worker daemon loading monorepo root .env
bun run start

# Type check, lint & unit tests
bun run typecheck
bun run lint
bun test
```
