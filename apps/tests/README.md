# Integration Test Suite (`apps/tests`)

The **Integration Test Suite** is a full-stack end-to-end integration and system verification harness built with Bun's native test runner (`bun:test`).

For the complete inventory of test suites, see [Testing Documentation](../../docs/applications/TESTING.md).

---

## Key Features

* **Multi-Suite End-to-End Harness (`index.test.ts`)**: Exercises live trading workflows across the complete stack.
* **Full Stack Verification**: Dispatches real HTTP requests and WebSocket frames while querying PostgreSQL and Redis directly to verify asynchronous persistence and state mirroring.
* **Coverage Scope**:
  1. Authentication & JWT validation
  2. Protected admin market creation
  3. Collateral on-ramp deposits and off-ramp withdrawals
  4. Limit and Market order validation and placement
  5. Order cancellation and margin unlocking
  6. Multi-maker partial fills and price-time execution
  7. Position lifecycle (opening, adding, scaling down, flipping)
  8. Liquidation and maintenance margin triggers
  9. Real-time WebSocket streaming simulation

---

## Running Tests

Ensure all platform services (`apps/backend`, `apps/engine`, `apps/ws`, `apps/db-events`, PostgreSQL, Redis) and root `.env` variables are running before executing integration tests:

```bash
# Run all integration tests
bun test index.test.ts

# Run specific suite by pattern
bun test index.test.ts -t "Authentication"

# Typecheck test files
bun run typecheck
```
