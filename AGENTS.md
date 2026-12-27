<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": true` in the root `turbo.json` or `turbo.jsonc` to opt in; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

# Perps Monorepo — Agent Guide

Event-driven perpetual futures exchange built on **Bun + TypeScript**, **Turborepo**, **Express**, **Redis 7**, **PostgreSQL (Prisma 7)**, and **React (Vite + Zustand)**.

---

## 1. Monorepo Map

| Package | Role | Entry / Key Path |
| :--- | :--- | :--- |
| `apps/engine` | Single-process matching engine, risk/liquidation/funding, Binance mark price oracle | [apps/engine/index.ts](apps/engine/index.ts), [src/](apps/engine/src) |
| `apps/ws` | WebSocket gateway bridging Redis Pub/Sub & Hashes to browsers/bots | [apps/ws/index.ts](apps/ws/index.ts), [src/](apps/ws/src) |
| `apps/backend` | Express REST API (auth, orders via Redis loopback, collateral, `/user/live`) | [apps/backend/index.ts](apps/backend/index.ts) |
| `apps/db-events` | Consumer worker persisting `db-events` stream to Postgres | [apps/db-events/index.ts](apps/db-events/index.ts) |
| `apps/web` | Vite + React SPA (`useAuthStore`, `useUserStore`, `useMarketStore`) | [apps/web/src/](apps/web/src) |
| `apps/bots` | Market-maker & taker bots (reacts to `pub:user:bot_market_maker` via WS) | [apps/bots/index.ts](apps/bots/index.ts) |
| `apps/tests` | Integration test harness (`index.test.ts`) | [apps/tests/index.test.ts](apps/tests/index.test.ts) |
| `packages/common` | Shared types and Redis stream/event contracts | [packages/common/](packages/common) |
| `packages/db` | Prisma 7 schema, migrations, and `@prisma/adapter-pg` client | [packages/db/](packages/db) |

---

## 2. Core Dataflow & Redis Contracts

Services are isolated processes and communicate exclusively through Redis:

- **Redis Streams (reliable queues — `xAdd` / `xReadGroup` + `xAck`):**
  - `engine`: `apps/backend` → `apps/engine` commands (`CREATE_ORDER`, `CANCEL_ORDER`, `EXIT_POSITION`, `ON_RAMP`, `OFF_RAMP`, `CREATE_MARKET`)
  - `db-events`: `apps/engine` → `apps/db-events` async Postgres mutations (`WALLET_UPDATE`, `POSITION_UPDATED`, `POSITION_LIQUIDATED`, `POSITION_BANKRUPT`, etc.)
- **Redis Pub/Sub (fire-and-forget live push & loopback replies):**
  - `pub:backend:<instanceId>`: `apps/engine` → `apps/backend` per-instance loopback responses (`loopbackId`)
  - `pub:depth:<marketId|symbol>`, `pub:trades:<marketId|symbol>`, `pub:markPrice:<baseToken|symbol|marketId>`
  - `pub:user:<userId>` (private `USER_SNAPSHOT`, `WALLET_UPDATE`, `ORDER_UPDATE`, `ORDER_CANCELLED`)
- **Redis Hashes & Keys (cached read snapshots + crash recovery):**
  - `market:<id|symbol>:depth`, `market:<id|symbol>:markPrice`, `market:markPrices`
  - `user:<userId>:balances` (`"data"`), `user:<userId>:positions`, `user:<userId>:open_orders`
  - `engine:snapshot:latest` (5-min & shutdown RAM snapshot with `lastProcessedStreamId`; Postgres `bootstrapEngine()` is fallback only)

---

## 3. Critical Domain Invariants & Wire Gotchas

1. **Single-Lock Engine Serialization:** All mutations to engine RAM (`balances`, `positions`, `orderbooks`) must run inside `withEngineLock` ([engineLock.ts](apps/engine/src/utils/engineLock.ts)) so stream bursts, 1s liquidation sweeps, and hourly funding never interleave mid-`await`.
2. **Collateral Split (`locked_bal` vs `pos.margin`):** `user.locked_bal` tracks **only resting limit orders**; open position margin lives in `pos.margin`. Never subtract `pos.margin` from `locked_bal` during liquidation or funding.
3. **Decimal Precision:** Use `Decimal` (`decimal.js`) for balances, quantities, margins, bankruptcy prices, and funding payouts—never raw `parseFloat` math before updating `Decimal`-backed state.
4. **Derived Indexes:** `userOpenOrders` in `apps/engine` RAM and `user:*:open_orders` in Redis are secondary `O(1)` indexes rebuilt from `bids`/`asks` on snapshot restore (`MirrorOpenOrder`).
5. **Preserved Wire Strings (Do NOT rename casually):**
   - `POSITION_LIQUIDATED` payload uses `status: "SUCESSS"` (read by backend/docs).
   - `POSITION_BANKRUPT` payload uses `reason: "FUNDING_INSOLVANCY"`.
   - `apps/ws` unsubscribe ack sends `type: "unsubscribe"`.

---

## 4. Inspection & Refactoring Standard

When inspecting, auditing, modularizing, or cleaning up any folder or file in `Perps`, activate and follow the **`sumedhs-thinking`** skill ([SKILL.md](.agents/skills/sumedhs-thinking/SKILL.md)):

- Always trace downstream callers and Redis/DB contracts (`git grep`) before renaming or deleting.
- Question whether complex locks, caches, or async coordination can be **eliminated from first principles** instead of patched.
- Keep `index.ts` files thin; separate config (`config.ts`), types (`types.ts`), pure math, state registries, and I/O adapters.
- Keep existing comments' direct, "why"-focused clarity; do not invent unverified behavior.

---

## 5. Verification Commands

Run the relevant typecheck after edits (from `Perps/`):
- **Bun apps** (`engine`, `ws`, `backend`, `db-events`, `bots`, `tests`):
  ```bash
  cd apps/<app> && bun run typecheck
  ```
- **Frontend (`web`):**
  ```bash
  cd apps/web && bun run check-types
  ```
- **Monorepo check:** `bun run check-types`
