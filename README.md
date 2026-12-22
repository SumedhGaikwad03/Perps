# Perps Trading Platform

A high-performance, event-driven perpetual futures exchange built with **TypeScript**, **Bun**, **Turborepo**, **Express**, **Redis Streams**, **PostgreSQL** ([Prisma ORM](https://www.prisma.io)), and **React** (Vite + Tailwind CSS).

For complete technical and architectural documentation, refer to the [docs/](docs/README.md) directory.

---

## Architecture Overview

```
                      ┌───────────────────────┐
                      │    Web Terminal UI    │
                      │       (apps/web)      │
                      └───────────┬───────────┘
                                  │ HTTP / WS
            ┌─────────────────────┴─────────────────────┐
            ▼                                           ▼
┌───────────────────────┐                   ┌───────────────────────┐
│     REST Gateway      │                   │   WebSocket Gateway   │
│     (apps/backend)    │                   │       (apps/ws)       │
└───────────┬───────────┘                   └───────────▲───────────┘
            │ xAdd 'engine'                             │ Pub/Sub & Hashes
            ▼                                           │
┌───────────────────────────────────────────────────────┴───────────┐
│                           Redis 7 Server                          │
│   Streams: 'engine' | 'db-events'                                 │
│   Hashes:  market:*:depth | user:*:balances | user:*:open_orders  │
│   PubSub:  pub:depth:* | pub:trades:* | pub:user:* | pub:backend:*│
└───────────▲───────────────────────────────────────────▲───────────┘
            │ xReadGroup                                │ xAdd
            ▼                                           │
┌───────────────────────┐                   ┌───────────┴───────────┐
│    Matching Engine    │                   │   DB Events Worker    │
│     (apps/engine)     │                   │    (apps/db-events)   │
└───────────▲───────────┘                   └───────────┬───────────┘
            │ Mark Prices                               │ Prisma Transactions
            │                                           ▼
┌───────────┴───────────┐                   ┌───────────────────────┐
│   Binance Futures WS  │                   │  PostgreSQL Database  │
└───────────────────────┘                   └───────────────────────┘
```

---

## Applications & Packages

### Applications (`apps/`)
* **[apps/backend](apps/backend/README.md)**: Express REST API server providing user authentication, order submission via per-instance Redis Pub/Sub loopback, collateral on-ramp/off-ramp, and cached orderbook/candle/trade queries.
* **[apps/engine](apps/engine/README.md)**: Deterministic in-memory matching engine, risk manager, liquidation sweeper (1s interval), hourly funding settlements, and Binance mark price oracle.
* **[apps/ws](apps/ws/README.md)**: Real-time WebSocket streaming gateway bridging Redis Pub/Sub channels (`depth`, `trades`, `markPrice`, `user`) to browsers.
* **[apps/db-events](apps/db-events/README.md)**: Background consumer group worker persisting trade fills, orders, positions, and balances to PostgreSQL.
* **[apps/web](apps/web/README.md)**: Vite + React trading terminal with multi-page navigation (`/live`, `/markets`, `/portfolio`), TradingView candlestick charts backed by historical fills, Reduce Only position exit controls, real-time portfolio risk metrics, and L2 orderbook ladders.
* **[apps/bots](apps/bots/README.md)**: Automated market-maker and retail taker liquidity bots for local trading simulation.
* **[apps/tests](apps/tests/README.md)**: End-to-end integration test harness executing multi-party trading simulations.

### Shared Packages (`packages/`)
* **[packages/common](packages/common/README.md)**: Shared TypeScript domain types, Decimal helpers, Redis/WS channel helpers, and event/stream contracts.
* **[packages/db](packages/db/README.md)**: PostgreSQL Prisma 7 schema, lazy client initialization (`requireDb()`), and `@prisma/adapter-pg` client.
* **[packages/typescript-config](packages/typescript-config/package.json)**: Shared Bun `tsconfig` preset (`@repo/typescript-config/bun.json`).

---

## Quick Start

### 1. Prerequisites
* [Bun v1.4.3+](https://bun.com)
* PostgreSQL 16 (`localhost:5435` for local Docker setup)
* Redis 7 (`localhost:6379`)

### 2. Installation & Schema Sync
```bash
# Install dependencies across all workspaces
bun install

# Push Prisma schema to PostgreSQL and generate client
bun run --cwd packages/db db:push
bun run --cwd packages/db db:generate

# Optionally seed local bot accounts
bun run --cwd apps/bots seed
```

### 3. Launching Services
Start the full stack together with the monorepo runner (`scripts/start-all.ts`), which starts `perps-redis`/`perps-postgres` if needed and launches all services:
```bash
# Single terminal runner (supports --verbose or --no-bots)
bun run start

# Or open each service in its own Windows Terminal tab
bun run start:tabs
```

Or run services individually in separate terminals:
```bash
bun run --cwd apps/engine index.ts
bun run --cwd apps/db-events index.ts
bun run --cwd apps/backend index.ts
bun run --cwd apps/ws index.ts
bun run --cwd apps/web dev
bun run --cwd apps/bots index.ts
```

---

## Monorepo Commands

* **Start all services**: `bun run start` (`scripts/start-all.ts`)
* **Build all**: `bun run build`
* **Type check all**: `bun run check-types`
* **Lint all**: `bun run lint`
* **Format code**: `bun run format`

---

## Detailed Documentation Directory

For guides, schemas, and specifications, explore [docs/](docs/README.md):
* [Architecture & Request Lifecycle](docs/architecture/SYSTEM_OVERVIEW.md)
* [REST API Reference](docs/api/REST_API_REFERENCE.md)
* [WebSocket Protocol](docs/api/WEBSOCKET_API.md)
* [Trading Lifecycle & Risk Engine](docs/trading/TRADING_LIFECYCLE.md)
* [Redis Topology & Events](docs/infrastructure/REDIS_ARCHITECTURE.md)
* [Database Schema & Models](docs/infrastructure/DATABASE_SCHEMA.md)
* [Local Setup & Deployment](docs/development/SETUP.md)
