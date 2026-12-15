# DB Events Worker (`apps/db-events`)

The **DB Events Worker** is an asynchronous background consumer that ingests trading and state-change events emitted by the matching engine and persists them durably into PostgreSQL using Prisma ORM.

For complete persistence patterns, see [apps/db-events Documentation](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/applications/DB_EVENTS_WORKER.md) and [Data Persistence](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/infrastructure/DATA_PERSISTENCE.md).

---

## Key Features

* **Decoupled Durability**: Keeps PostgreSQL latency out of the matching engine execution loop.
* **Stream Ingestion & PEL Recovery**: Consumes from Redis stream `db-events` using consumer group `db-consumer-group`, draining unacked PEL entries (`id: "0"`) on startup or after failures before resuming `id: ">"`.
* **Transactional Coalescing**: Coalesces repeated `WALLET_UPDATE` and `POSITION_UPDATED` snapshots per batch (`COUNT: 100`, `BLOCK: 2000ms`), executes structural writes and final snapshots inside one `prisma.$transaction`, and falls back to per-entry isolation for poison-pill messages.
* **Idempotent Fills & Decimal Math**: Assigns deterministic `Fill.id` values and accumulates `Order.filledQty` using `Decimal`.
* **Safe Trimming**: Trims `db-events` via `XTRIM MINID` only when the PEL is empty (`drainingPending === false`).
* **Supported Events**:
  - `TRADE_EXECUTED`: Creates new `Fill` rows idempotently and updates maker/taker `Order.filledQty` and `status`.
  - `ORDER_ACCEPTED`: Upserts resting orders (`status: "OPEN"`).
  - `ORDER_CANCELLED`: Marks orders as `CANCELLED` and clears `lockedMargin`.
  - `POSITION_UPDATED`: Upserts user positions (`size`, `entryPrice`, `leverage`).
  - `WALLET_UPDATE`: Upserts user wallet balances (`amountAvail`, `amountLocked`).
  - `POSITION_LIQUIDATED` & `POSITION_BANKRUPT`: Zeroes position size and cancels remaining open orders.

---

## Running the Worker

```bash
# Run worker daemon
bun run index.ts

# Type check
bun run typecheck

# Unit tests
bun test
```
