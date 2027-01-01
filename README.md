# Perps Trading Platform

A high-performance, event-driven perpetual futures exchange built with **TypeScript**, **Bun**, **Turborepo**, **Express**, **Redis Streams**, **PostgreSQL** ([Prisma ORM](https://www.prisma.io)), and **React** (Vite + Tailwind CSS).

For complete technical and architectural documentation, refer to the [docs/](docs/README.md) directory.

---

## Architecture Overview

```text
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
│   Streams:  engine | db-events                                    │
│   Hashes:   market:*:depth | market:*:markPrice | market:markPrices│
│             user:*:balances | user:*:positions | user:*:open_orders│
│   Cache & Recovery: cache:candles:* | engine:snapshot:latest      │
│   Pub/Sub:  pub:depth:* | pub:trades:* | pub:markPrice:*          │
│             pub:user:* | pub:backend:<instanceId>                 │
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
│ Binance Market Stream │                   │  PostgreSQL Database  │
└───────────────────────┘                   └───────────────────────┘
```

---

## Applications & Packages

### Applications (`apps/`)
* **[apps/backend](apps/backend/README.md)**: Express 5 REST gateway providing JWT auth, 1-click Demo Mode (`POST /api/v1/demo-login`), order routing via per-instance Redis Pub/Sub loopback with overload shedding (`503`/`504`), token-bucket & fixed-window rate limiting, and Redis-cached OHLCV candle queries.
* **[apps/engine](apps/engine/README.md)**: Single-writer in-memory L2 CLOB (`withEngineLock`), `decimal.js` fixed-precision risk & margin engine, Cancel-Maker Self-Trade Prevention, stream-sequenced liquidations + Auto-Deleveraging (ADL) fallback, 10s TWAP / hourly UTC funding settlements, Binance market price oracle, and hybrid crash recovery (`engine:snapshot:latest` + prefix replay + Postgres fallback).
* **[apps/ws](apps/ws/README.md)**: Stateless Bun WebSocket gateway bridging Redis Pub/Sub feeds (`depth`, `trades`, `markPrice`, `user`) to browsers with per-IP socket limits and message throttling.
* **[apps/db-events](apps/db-events/README.md)**: Transactional Redis Stream consumer worker coalescing balance/position snapshots and persisting idempotent fills, orders, and positions to PostgreSQL.
* **[apps/web](apps/web/README.md)**: Vite + React 19 trading terminal with lazy-loaded views (`/live`, `/markets`, `/portfolio`), TradingView Lightweight Charts (default `15m` candles), 1-click paper trading demo login, real-time portfolio risk metrics, and L2 orderbook ladders.
* **[apps/bots](apps/bots/README.md)**: Automated market-maker and retail taker liquidity bots subscribed to `apps/ws` mark-price and private fill feeds.
* **[apps/tests](apps/tests/README.md)**: End-to-end integration test harness executing multi-party trading simulations against live services.

### Shared Packages (`packages/`)
* **[packages/common](packages/common/README.md)**: Shared domain constants, `Decimal` helpers, rate-limit primitives, Redis/WS channel contracts, and stream/event payloads (`common/*` subpaths).
* **[packages/db](packages/db/README.md)**: PostgreSQL Prisma 7 schema, lazy client initialization (`requireDb()`), and `@prisma/adapter-pg` connection adapter.
* **[packages/typescript-config](packages/typescript-config/package.json)**: Shared Bun `tsconfig` preset (`@repo/typescript-config/bun.json`).

---

## Quick Start

### 1. Prerequisites
* [Bun v1.4.3+](https://bun.com)
* Docker & Docker Compose (runs PostgreSQL 16 and Redis 7 via [`deploy/docker-compose.infra.yml`](deploy/docker-compose.infra.yml))

### 2. Environment & Infrastructure Setup
```bash
# 1. Create root .env from the template and review POSTGRES_PORT / secrets
cp .env.example .env

# 2. Start PostgreSQL 16 (:5432 default, or POSTGRES_PORT from .env) and Redis 7 (:6379)
docker compose --env-file .env -f deploy/docker-compose.infra.yml up -d --wait
```
*(Note: [`scripts/start-all.ts`](scripts/start-all.ts) checks Redis on `:6379` and Postgres on `:5435` if you configure a non-default local Docker port.)*

### 3. Install Dependencies & Sync Schema
```bash
# Install workspace dependencies
bun install

# Generate Prisma client and push schema to PostgreSQL
bun run --cwd packages/db db:generate
bun run --cwd packages/db db:push

# Optionally seed local bot accounts
bun run --cwd apps/bots seed
```

### 4. Launching Services
Start the full stack together with [`scripts/start-all.ts`](scripts/start-all.ts):
```bash
# Single terminal runner (supports --verbose or --no-bots)
bun run start

# Or open each service in its own Windows Terminal tab
bun run start:tabs
```

Or run services individually (using each workspace's `start` script so root `.env` is loaded via `--env-file=../../.env`):
```bash
bun run --cwd apps/engine start
bun run --cwd apps/db-events start
bun run --cwd apps/backend start
bun run --cwd apps/ws start
bun run --cwd apps/web dev
bun run --cwd apps/bots start
```

---

## Monorepo Commands

* **Start all services:** `bun run start` (`scripts/start-all.ts`)
* **Build frontend bundle:** `bun run build`
* **Typecheck all workspaces:** `bun run check-types`
* **Lint all workspaces:** `bun run lint`
* **Format code:** `bun run format`
* **Run offline unit test suites:**
  ```bash
  bun test --cwd apps/backend
  bun test --cwd apps/engine
  bun test --cwd apps/db-events
  bun test --cwd apps/ws
  bun test --cwd apps/bots
  bun test --cwd apps/web
  ```

---

## Production Deployment & CI/CD

* **CI/CD ([`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml)):** Runs monorepo typecheck, Biome lint, Vite build, and all 6 workspace unit test suites on push/PR to `main`, then deploys over SSH on `main` pushes.
* **Single-VM Stack ([`deploy/`](deploy/deploy.sh)):** Provisions Postgres 16 + Redis 7 via Docker Compose, builds `apps/web`, manages Bun workers with PM2 ([`ecosystem.config.cjs`](deploy/ecosystem.config.cjs), [`ecosystem.bots.config.cjs`](deploy/ecosystem.bots.config.cjs)), and serves traffic behind Caddy + Cloudflare edge proxies ([`Caddyfile`](deploy/Caddyfile)).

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
