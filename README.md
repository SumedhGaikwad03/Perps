# Perps Trading Platform

An event-driven **perpetual futures exchange** built with **TypeScript**, **Bun**, **Turborepo**, **Express 5**, **Redis 7** (Streams, Pub/Sub, Hash Mirrors), **PostgreSQL 16** (Prisma 7), and **React 19** (Vite + TradingView Lightweight Charts).

> **Live Production Terminal:** [https://packbag.sumedhgaikwad.com](https://packbag.sumedhgaikwad.com)
> Click **"Demo Mode"** in the terminal to spin up an instant disposable session (`POST /api/v1/demo-login`) pre-funded with `$25,000` paper USDC collateral — no signup required.

---

## Core Engineering Highlights

* **Single-Writer In-Memory CLOB (`apps/engine`):** Matches limit (`GTC`, `FOK`, `IOC`) and market orders in price-time priority (`FIFO`) inside `withEngineLock`, using binary-search sorted price levels, Cancel-Maker Self-Trade Prevention (STP), and multi-level sweep margin estimation.
* **Fixed-Precision Financial Math:** Uses `decimal.js` across order validation, PnL, liquidations, funding, and 24h metrics, with canonical decimal `string` serialization across REST, WebSockets, Redis, and PostgreSQL to eliminate IEEE-754 float drift.
* **Risk Engine, Liquidations, ADL & Funding:** Executes stream-sequenced liquidation sweeps on mark-price and funding turns (`equity <= qty * markPrice * 0.025`), routing bankruptcy closes through reverse `IOC` orders + profitable-counterparty Auto-Deleveraging (ADL), backed by 10s TWAP sampling (`±5 bps` clamp) and hourly zero-sum funding settlements.
* **Crash-Safe Hybrid State Recovery:** Snapshots RAM orderbooks, balances, positions, and TWAP buckets to `engine:snapshot:latest`, silently replays committed un-snapshotted `engine` stream entries on reboot before draining pending (`PEL`) entries, and falls back to PostgreSQL hydration (`bootstrapEngine()`) on cold start.
* **Low-Latency Reads, Caching & Backpressure (`apps/backend`, `apps/ws`, `apps/db-events`):** Routes writes via per-instance Redis Pub/Sub loopback (`503` overload shedding / `504` timeouts), protects routes with bounded token-bucket & fixed-window rate limits, caches time-bounded OHLCV SQL queries in Redis (`15s` TTL with stampede coalescing), and persists Postgres batches asynchronously with idempotent `Fill` IDs and poison-pill isolation.
* **Automated CI/CD & Production Infrastructure:** GitHub Actions ([`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml)) runs workspace typechecks, Biome linting, Vite bundle builds, and unit tests before deploying over SSH to AWS EC2 running Caddy (trusted Cloudflare proxy headers), PM2 workers, and Dockerized PostgreSQL + Redis.

---

## System Architecture

```mermaid
flowchart LR
    subgraph Edge ["Client & Edge"]
        UI["Web Terminal UI (React 19 + Lightweight Charts)"]
        EdgeProxy["Cloudflare + Caddy Reverse Proxy"]
    end

    subgraph Gateways ["Stateless Gateways"]
        API["REST API (Express 5 :3000)"]
        WS["WebSocket Gateway (Bun :3001)"]
    end

    subgraph Redis ["Redis 7 Event Bus & Mirrors"]
        Streams["Streams: engine | db-events"]
        PubSub["Pub/Sub: pub:depth | pub:trades | pub:markPrice | pub:user | pub:backend"]
        Cache["Hashes & Recovery: market:* | user:* | cache:candles:* | engine:snapshot:latest"]
    end

    subgraph Workers ["Core Daemons & Storage"]
        Engine["Matching & Risk Engine (Single-Writer CLOB)"]
        DBWorker["DB Events Worker (Transactional Batcher)"]
        Bots["Market-Maker & Taker Bots"]
        Postgres[("PostgreSQL 16 (Prisma 7)")]
        Binance["Binance Spot Ticker Stream"]
    end

    UI -->|HTTPS / WSS| EdgeProxy
    EdgeProxy -->|/api/*| API
    EdgeProxy -->|/ws| WS

    API <-->|XADD engine + pub:backend RPC| Redis
    API -->|Candles / History / Markets| Postgres
    Engine -->|XREADGROUP engine + MULTI/EXEC| Redis
    Binance -->|Live Mark Ticks| Engine
    WS <--|pSubscribe pub:*| Redis
    DBWorker -->|XREADGROUP db-events| Redis
    DBWorker -->|Coalesced $transaction| Postgres
    Bots -->|REST Orders| API
    Bots <-->|Live Feeds| WS
```

---

## Order Lifecycle: Synchronous HTTP over an Async Stream

How `apps/backend` gives callers immediate HTTP responses while keeping `apps/engine` strictly single-threaded and deterministic:

```mermaid
sequenceDiagram
    actor Trader as Trader UI
    participant API as REST API
    participant Redis as Redis 7
    participant Engine as Matching Engine
    participant WS as WebSocket Gateway
    participant DB as DB Events Worker
    participant PG as PostgreSQL 16

    Trader->>API: POST /api/v1/order (JWT + Rate Limit)
    API->>Redis: XADD engine (loopbackId, CREATE_ORDER)
    Engine->>Redis: XREADGROUP engine (inside withEngineLock)
    Note over Engine: Validate tick/step/margin, STP, FIFO match, update RAM
    Engine->>Redis: MULTI/EXEC (XADD db-events + user balances)
    Engine->>Redis: PUBLISH pub:backend, pub:trades, pub:user
    Redis-->>API: Resolve loopbackId
    API-->>Trader: HTTP 200 (orderId, status, fills)
    Redis-->>WS: Broadcast depth, trade tape & USER_SNAPSHOT
    WS-->>Trader: Real-time UI stream updates
    DB->>Redis: XREADGROUP db-events
    DB->>PG: Coalesced $transaction (Fills, Orders, Positions)
```

---

## Monorepo Components

| Module | Role | Spec |
| :--- | :--- | :--- |
| **`apps/engine`** | In-memory CLOB, risk/liquidation engine, ADL, TWAP funding, Binance oracle, crash recovery | [README](apps/engine/README.md) |
| **`apps/backend`** | Express 5 REST gateway, auth/demo accounts, Redis loopback RPC, rate limiting, cached OHLCV candles | [README](apps/backend/README.md) |
| **`apps/ws`** | Stateless Bun WebSocket fan-out bridging Redis Pub/Sub topics to browsers & bots | [README](apps/ws/README.md) |
| **`apps/db-events`** | Transactional Redis Stream worker coalescing wallet/position snapshots and idempotent fills | [README](apps/db-events/README.md) |
| **`apps/web`** | React 19 trading terminal (`/live`, lazy-loaded `/markets` & `/portfolio`, Lightweight Charts) | [README](apps/web/README.md) |
| **`apps/bots`** | Multi-level market-maker and taker bots maintaining live orderbook depth | [README](apps/bots/README.md) |
| **`apps/tests`** | End-to-end integration harness validating multi-party trading, WS, and Postgres state | [README](apps/tests/README.md) |
| **`packages/common`** | Shared `Decimal` math helpers, rate-limit primitives, WS/Redis contracts, engine/DB payloads | [README](packages/common/README.md) |
| **`packages/db`** | Prisma 7 schema (`User`, `Market`, `Wallet`, `Position`, `Order`, `Fill`) and `@prisma/adapter-pg` client | [README](packages/db/README.md) |
| **`deploy/`** | Production [`deploy.sh`](deploy/deploy.sh), [`Caddyfile`](deploy/Caddyfile), PM2 configs, Docker Postgres/Redis | [`deploy.sh`](deploy/deploy.sh) |

---

## Architecture Documentation

For API payloads, risk math formulas, and state diagrams, see [`docs/`](docs/README.md):
* [System Overview](docs/architecture/SYSTEM_OVERVIEW.md) · [Application Flow](docs/architecture/APPLICATION_FLOW.md)
* [Trading Lifecycle](docs/trading/TRADING_LIFECYCLE.md) · [Risk Engine](docs/trading/RISK_ENGINE.md) · [Matching Engine](docs/trading/MATCHING_ENGINE.md)
* [REST API Reference](docs/api/REST_API_REFERENCE.md) · [WebSocket Protocol](docs/api/WEBSOCKET_API.md)
* [Redis Topology](docs/infrastructure/REDIS_ARCHITECTURE.md) · [Database Schema](docs/infrastructure/DATABASE_SCHEMA.md) · [VM Deployment](docs/infrastructure/VM_DEPLOYMENT.md)
