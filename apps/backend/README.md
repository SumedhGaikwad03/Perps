# Backend Service (`apps/backend`)

The **Backend Service** is an Express application running on Bun that serves as the HTTP REST gateway for the Perps Trading Platform.

For broader architectural context, see [apps/backend Documentation](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/applications/BACKEND.md) and the [REST API Reference](file:///c:/Users/777su/Desktop/Perps_Project/Perps/docs/api/REST_API_REFERENCE.md).

---

## Key Features

* **User Authentication**: Bun native password hashing (`Bun.password.hash`) and 8-hour JWT issuance.
* **Per-Instance Engine RPC (`src/services/loopback.ts`)**: Publishes commands to the durable Redis Stream (`engine`) and receives correlated replies over per-instance Redis Pub/Sub (`pub:backend:<instanceId>`) with a 10-second timeout and graceful shutdown drain.
* **Low-Latency Snapshot Reads**: Serves L2 orderbook depth, mark prices, and `/user/live` snapshots directly from Redis Hashes without hitting the matching engine.
* **CORS & Error Handling**: Configured CORS origins and Express 5 global error handling.

---

## API Routes Overview

* **Auth**:
  - `POST /api/v1/signup`: Register new account and wallet.
  - `POST /api/v1/signin`: Authenticate and obtain JWT.
* **Trading**:
  - `POST /api/v1/order`: Create Limit or Market order (authenticated).
  - `DELETE /api/v1/order/:orderId`: Cancel open limit order (authenticated).
  - `POST /api/v1/exitPosition`: Market exit position (authenticated).
* **Markets**:
  - `GET /api/v1/insurance-fund`: Fetch live insurance fund balance (public).
  - `GET /api/v1/market/depth`: Fetch L2 orderbook snapshot (public).
  - `GET /api/v1/markets`: List all markets with 24h Decimal stats (public).
  - `GET /api/v1/live`: Live system and market status (public).
  - `POST /api/v1/admin/market`: Admin create new market (admin secret required).
* **Collateral**:
  - `POST /api/v1/onRamp`: Deposit collateral into wallet (authenticated).
  - `POST /api/v1/offRamp`: Withdraw collateral from wallet (authenticated).
* **User State**:
  - `GET /api/v1/user/live`: Fetch live balances, positions, and open orders from Redis.
  - `GET /api/v1/user/tradeHistory`: Fetch recent matched fills from PostgreSQL.

---

## Running the Service

```bash
# Run backend service (Port 3000)
bun run index.ts

# Type check
bun run typecheck

# Unit tests
bun test
```
