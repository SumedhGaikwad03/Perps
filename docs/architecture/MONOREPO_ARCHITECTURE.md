# Monorepo Architecture

The Perps platform is organized as a unified monorepo managed with **Turborepo** and **Bun Workspaces**. This structure enforces type sharing, centralized configuration, and independent deployability of distinct services while sharing database schemas and domain models.

---

## 1. Workspace Layout

The root configuration file [package.json](file:///c:/Users/777su/Desktop/Perps_Project/Perps/package.json) defines two primary workspace glob patterns:
```json
{
  "workspaces": [
    "apps/*",
    "packages/*"
  ]
}
```

```
Perps/
├── package.json               # Root workspace metadata and Turborepo devDependencies
├── turbo.json                 # Turborepo task pipelines and caching rules
├── bun.lock                   # Deterministic dependency lockfile
├── AGENTS.md                  # Turborepo-managed agent guidance block
├── README.md                  # Root project documentation
├── docs/                      # Canonical technical documentation
├── apps/
│   ├── backend/               # REST API HTTP service (Express)
│   ├── engine/                # Core in-memory matching and risk engine
│   ├── ws/                    # WebSocket streaming gateway
│   ├── db-events/             # Redis-to-PostgreSQL persistence worker
│   ├── tests/                 # 24-suite integration test harness
│   ├── bots/                  # Market-maker and retail taker liquidity bots
│   └── web/                   # Vite + React trading user interface
└── packages/
    ├── common/                # Shared domain types, rate-limit primitives, and event schemas
    ├── db/                    # Prisma 7 schema, PostgreSQL migrations, client
    └── typescript-config/     # Shared tsconfig.json presets
```

---

## 2. Dependency Graph and Inter-Package Linkage

```mermaid
graph TD
    subgraph packages ["Shared Packages"]
        common["packages/common"]
        db["packages/db"]
        tsconfig["packages/typescript-config"]
    end

    subgraph apps ["Applications"]
        backend["apps/backend"]
        engine["apps/engine"]
        ws["apps/ws"]
        dbevents["apps/db-events"]
        bots["apps/bots"]
        tests["apps/tests"]
        web["apps/web"]
    end

    %% Internal package dependencies
    backend --> common
    backend --> db
    engine --> common
    engine --> db
    ws --> common
    dbevents --> common
    dbevents --> db
    bots --> common
    bots --> db
    tests --> common
    tests --> db
    web --> common

    %% Config dependencies
    apps -.-> tsconfig
    packages -.-> tsconfig
```

### Shared Package Responsibilities:
1. **`packages/common`**: Contains no external runtime dependencies. Exports TypeScript type definitions (`toEngine`, `DbEventMessage`, `OrderAcceptedPayload`, `MirrorOpenOrder`, etc.) used across the backend, engine, worker, and frontend.
2. **`packages/db`**: Encapsulates Prisma ORM schemas, database migrations, and exposes the initialized singleton `prisma` client backed by `@prisma/adapter-pg`.
3. **`packages/typescript-config`**: Standardizes TypeScript compiler options across all packages (`base.json`, `nextjs.json`, `react-library.json`).
4. **`packages/eslint-config`**: Standardizes linting rules (`base.js`, `next.js`, `react-internal.js`).
5. **`packages/ui`**: Component library housing shared React UI primitives.

---

## 3. Turborepo Task Pipeline

The repository's task pipelines are configured in [turbo.json](file:///c:/Users/777su/Desktop/Perps_Project/Perps/turbo.json):

```json
{
  "$schema": "https://turborepo.dev/schema.json",
  "ui": "tui",
  "tasks": {
    "build": {
      "dependsOn": ["^build"],
      "inputs": ["$TURBO_DEFAULT$", ".env*"],
      "outputs": [".next/**", "!.next/cache/**", "!.next/dev/**"]
    },
    "lint": {
      "dependsOn": ["^lint"]
    },
    "check-types": {
      "dependsOn": ["^check-types"]
    },
    "dev": {
      "cache": false,
      "persistent": true
    }
  }
}
```

### Pipeline Execution Behavior:
* **`build`**: Topologically builds upstream dependencies first (`^build`). Passes `.env*` inputs and captures `apps/web/dist` production output.
* **`check-types`**: Runs `check-types` / `tsc --noEmit` across monorepo packages in dependency order to ensure static type safety across package boundaries.
* **`lint`**: Runs project linting rules across all workspaces.
* **`dev`**: Configured as `cache: false` and `persistent: true` to support concurrent long-running daemons during local development.
