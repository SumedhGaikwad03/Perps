# Trading Bots (`apps/bots`)

Simulated market-maker (`bot_market_maker`) and retail taker (`bot_retail_taker`) service for keeping order books populated and testing live matching/WebSocket flows.

- **Market Maker (`src/marketMaker.ts`)**: Maintains a 7-level bid/ask ladder around live `markPrice:<baseToken>` ticks from `apps/ws`, cancels retreating quotes before posting replacements, reconciles resting orders via `/user/live`, and enforces collateral refills and `maxInventoryQty` skew flattening.
- **Taker (`src/takerBot.ts`)**: Submits randomized `MARKET` orders with periodic balance checks.
- **Seed (`src/seed.ts`)**: Creates the two bot accounts and initial wallets in Postgres.

## Environment Variables

Uses `JWT_SECRET` and `DATABASE_URL` (with optional `BACKEND_URL` defaulting to `http://localhost:3000/api/v1` and `WS_URL` defaulting to `ws://localhost:3001`).

## Commands

```bash
# Install workspace dependencies
bun install

# Seed bot users into Postgres (one-time)
bun run seed

# Start bot orchestrator
bun run index.ts

# Unit tests, typecheck & lint
bun test
bun run typecheck
bun run lint
```
