# Backend Service (`apps/backend`)

The **Backend Service** is an Express 5 application running on Bun that serves as the HTTP REST gateway for the Perps Trading Platform.

For broader architectural context, see [apps/backend Documentation](../../docs/applications/BACKEND.md) and the [REST API Reference](../../docs/api/REST_API_REFERENCE.md).

---

## Key Features

* **User Auth & Demo Mode**: Bun native password hashing (`Bun.password.hash`), 8-hour JWT issuance (`GET /me` Postgres verification), constant-time `ADMIN_SECRET` verification, and isolated 1-click Demo Accounts (`POST /api/v1/demo-login`).
* **Per-Instance Engine RPC (`src/services/loopback.ts`)**: Publishes commands to the durable Redis Stream (`engine`), awaits correlated replies over `pub:backend:<instanceId>` (`10s` timeout), sheds excess pending load (`503`), and drains in-flight requests on shutdown.
* **Rate Limiting & Overload Guards (`src/middleware/rateLimit.ts`)**: Bounded LRU token-bucket and fixed-window limiters per IP/user behind trusted loopback proxy headers (`32kb` JSON body cap, automated bot exemptions).
* **Low-Latency Snapshot & Cached Candle Reads**: Serves L2 orderbook depth and `/user/live` directly from Redis Hashes, and runs time-bounded OHLCV SQL queries behind a `15s` Redis read-through cache with single-flight coalescing (`src/services/marketStats.ts`).

---

## API Routes Overview

* **Health:**
  - `GET /health` and `GET /api/v1/health`: PostgreSQL and Redis readiness probe (`200` / `503`).
* **Auth & Demo:**
  - `POST /api/v1/signup`: Register new account and wallet.
  - `POST /api/v1/signin`: Authenticate and obtain JWT.
  - `GET /api/v1/me`: Verify active JWT session against PostgreSQL (`authMiddleware`).
  - `POST /api/v1/demo-login`: Provision a 24h paper trading demo account with initial margin.
* **Trading:**
  - `POST /api/v1/order`: Create Limit or Market order (authenticated).
  - `DELETE /api/v1/order/:orderId`: Cancel open limit order (authenticated).
  - `POST /api/v1/exitPosition`: Reduce-only market exit for an open position (authenticated).
* **Markets:**
  - `GET /api/v1/insurance-fund`: Fetch live insurance fund balance (Redis with Postgres fallback).
  - `GET /api/v1/market/depth`: Fetch L2 orderbook snapshot from Redis.
  - `GET /api/v1/market/candles`: Fetch OHLCV candlesticks (`1m`, `5m`, `15m`, `1h`, `4h`, `1D`).
  - `GET /api/v1/market/trades`: Fetch recent matched fills from PostgreSQL.
  - `GET /api/v1/markets`: List all markets with 24h `Decimal` stats.
  - `GET /api/v1/live`: Live system and market summary.
  - `POST /api/v1/admin/market`: Create new market (admin secret required).
* **Collateral:**
  - `POST /api/v1/onRamp`: Deposit collateral into wallet (authenticated).
  - `POST /api/v1/offRamp`: Withdraw collateral from wallet (authenticated).
* **User State:**
  - `GET /api/v1/user/live`: Fetch live balances, positions, and open orders from Redis.
  - `GET /api/v1/user/tradeHistory`: Fetch recent matched fills from PostgreSQL.

---

## Running the Service

```bash
# Run backend service loading monorepo root .env (Port 3000)
bun run start

# Type check, lint & unit tests
bun run typecheck
bun run lint
bun test
```
