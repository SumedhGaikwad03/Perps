# Database Package (`packages/db`)

The `packages/db` package encapsulates PostgreSQL schema definitions and exposes the lazily initialized Prisma 7 Client backed by `@prisma/adapter-pg` (`prisma`, `requireDb()`, `disconnectDb()`).

For complete relational schemas and model specifications, see [Database Architecture](../../docs/infrastructure/DATABASE_ARCHITECTURE.md) and [Database Schema](../../docs/infrastructure/DATABASE_SCHEMA.md).

---

## Key Features

* **Prisma ORM v7**: High-performance TypeScript database toolkit (`prisma.config.ts`).
* **Driver Adapter**: Uses `@prisma/adapter-pg` for PostgreSQL connection pooling, initialized lazily via `requireDb()` (call explicitly at service boot).
* **Core Models**:
  - `User`: Account credentials and profile.
  - `Market`: Derivative perpetual contract configuration.
  - `Wallet`: Collateral balances (`amountAvail`, `amountLocked`).
  - `Position`: Active directional perpetual holdings (`size`, `entryPrice`, `leverage` stored as decimal strings).
  - `Order`: Submitted orders and statuses (`OPEN`, `PARTIALLY_FILLED`, `FILLED`, `CANCELLED`).
  - `Fill`: Historical trade execution ledger indexed by market and maker/taker history.

---

## Database Commands

```bash
# Generate Prisma Client
bun run db:generate

# Sync schema to PostgreSQL
bun run db:push

# Open visual database browser
bunx prisma studio
```
