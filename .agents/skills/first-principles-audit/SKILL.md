---
name: first-principles-audit
description: >-
  First-principles code, file-management, and architecture audit workflow for the
  Perps monorepo. Use whenever the user asks to inspect, analyze, audit, simplify,
  clean up, or modularize any file or folder in this project.
---

# First-Principles Code & Architecture Audit

Follow this six-step procedure whenever inspecting or refactoring any directory or module in `Perps`.

## 1. Map Boundaries & Downstream Contracts First
Before suggesting renames, deletions, or structural changes, trace every external contract:
- Run `git grep -n "<symbol_or_key>" apps/ packages/` from `Perps/`.
- Identify all cross-process touchpoints:
  - **Redis Streams:** `engine`, `to-backend`, `db-events`
  - **Redis Hashes:** `market:*:depth`, `market:*:markPrice`, `market:markPrices`, `user:*:balances`, `user:*:positions`, `user:*:open_orders`
  - **Redis Pub/Sub:** `pub:depth:*`, `pub:trades:*`, `pub:markPrice:*`, `pub:user:*`
  - **HTTP / WS / DB payloads:** never rename a wire string (e.g., `"SUCESSS"`, `"FUNDING_INSOLVANCY"`, `"unsubscribe"`) unless all producers and consumers are updated together.

## 2. Identify Redundant & Dead Artifacts
Flag explicitly with exact paths and line ranges:
- Commented-out dead code blocks.
- Unused exported functions or constants (`git grep` shows 0 callers outside the module).
- Empty (`0`-byte) or abandoned files.
- Duplicated logic across files (e.g., inline margin formulas duplicating `risk/margin.ts`, or repeated reverse-close + ADL fallback blocks).

## 3. Question Complexity from First Principles
Before refactoring complex code as-is, ask: **Why does this mechanism exist, and can we eliminate the root complexity instead of patching around it?**
1. State the **actual goal** and the **real system constraints** (number of markets, single-process RAM vs multi-process Redis, frequency of events).
2. Spot **accidental complexity**—locks, `pending*` deduplication maps, caches, or retry state added only to survive an avoidable async race or over-engineered abstraction.
3. Prefer deleting the unnecessary mechanism when constraints allow (e.g., subscribing once at startup with `pSubscribe` instead of dynamic per-channel `SUBSCRIBE` + `pendingSubscriptions`, or chaining promises directly in `withEngineLock` instead of manual deferred promises).
4. Always state the **trade-off** of the simpler design (e.g., extra Redis traffic vs zero race conditions).

## 4. Evaluate File Management & Separation of Concerns
When a file grows past ~150 lines or mixes >2 jobs, propose a focused split matching the repo's `src/` conventions:
- `config.ts` — constants, intervals, env vars (no magic numbers buried in loops).
- `types.ts` — interfaces and message/payload contracts.
- Pure math / calculations — stateless functions testable without Redis or Prisma.
- State registries — in-memory `Map`/`Set` ownership and cleanup (`close`, re-auth, delete empty sets).
- I/O & transport adapters — Redis Pub/Sub, Streams (`flushDbEvents`), Prisma, HTTP/WS handlers.
- Thin `index.ts` — startup wiring and lifecycle hooks only.

## 5. Audit Readability & Runtime Safety
Check every inspected file for:
- **Deep nesting / oversized functions:** decompose multi-pass routines into named pass helpers and use early returns.
- **Financial precision:** use `Decimal` (`decimal.js`) consistently for balances, margin, quantities, and payouts; never mix `parseFloat` arithmetic with `Decimal`-backed state updates.
- **Boundary guards:** wrap external/Redis `JSON.parse` in `try/catch`, validate JWT fields (`userId`), and clean up collections on disconnect or account switch.
- **Typos & comments:** fix internal identifier/log typos while keeping wire contracts safe; replace noisy comments with concise "why" notes explaining non-obvious invariants.

## 6. Report Format & Verification
When **analyzing** a folder/file, present findings crisply in 4 sections with clickable `file://` links:
1. **Redundant / Dead Code** (file, lines, why it's safe to remove)
2. **First-Principles Simplifications** (root complexity, simpler alternative, trade-off)
3. **File Management & Architecture** (proposed file/module split + duplicated flows)
4. **Readability & Safety Bugs** (nesting, precision drift, unguarded parses, leaks, typos)

When **applying changes**:
1. Run the relevant package check from `Perps/`:
   - Bun services (`apps/engine`, `apps/ws`, `apps/backend`, `apps/db-events`, `apps/bots`, `apps/tests`): `bun run typecheck`
   - Web (`apps/web`): `bun run check-types`
2. Only `git commit` / `git push` when asked; batch commits logically using Conventional Commits (`refactor(ws): ...`, `fix(engine): ...`, `chore(...): ...`) and leave unrelated WIP unstaged.
