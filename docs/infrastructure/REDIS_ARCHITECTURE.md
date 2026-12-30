# Redis Architecture and Topology

Redis plays three fundamental roles in the Perps platform:
1. **Durable Message Broker (Streams)**: Decouples REST gateways, matching engines, and database workers using persistent append-only logs and consumer groups.
2. **Real-time Event Fanout (Pub/Sub)**: Distributes high-frequency orderbook changes, public trade prints, and private notifications to WebSocket gateways.
3. **Low-Latency In-Memory Mirror (Hashes)**: Caches active orderbook depth ladders, balances, open orders, and positions so read-heavy client queries bypass the matching engine.

---

## 1. Redis Infrastructure Topology

```mermaid
graph TD
    subgraph Producers
        BackendP["apps/backend"]
        EngineP["apps/engine"]
    end

    subgraph Redis_Instance ["Redis 7 Server"]
        subgraph Streams ["Redis Streams (At-least-once Durable Logs)"]
            StreamEngine["Stream: 'engine'<br/>Group: 'engine-consumer-group'"]
            StreamDBEvents["Stream: 'db-events'<br/>Group: 'db-consumer-group'"]
        end

        subgraph Hashes ["In-Memory Mirrors (Sub-Millisecond Key-Value)"]
            HashDepth["market:{marketId}:depth"]
            HashMarkPrice["market:{marketId}:markPrice<br/>market:markPrices"]
            HashBal["user:{userId}:balances"]
            HashPos["user:{userId}:positions"]
            HashOrders["user:{userId}:open_orders"]
        end

        subgraph PubSub ["Pub/Sub Channels (Zero-Persistence Fanout)"]
            PSBackend["pub:backend:{instanceId}"]
            PSDepth["pub:depth:{symbol}"]
            PSTrades["pub:trades:{symbol}"]
            PSMarkPrice["pub:markPrice:{symbol}<br/>pub:markPrice:{baseToken}"]
            PSUser["pub:user:{userId}"]
        end
    end

    subgraph Consumers
        EngineC["apps/engine"]
        BackendC["apps/backend"]
        DBWorker["apps/db-events"]
        WS["apps/ws"]
    end

    %% Stream flows
    BackendP -->|xAdd| StreamEngine
    StreamEngine -->|xReadGroup| EngineC
    EngineP -->|xAdd| StreamDBEvents
    StreamDBEvents -->|xReadGroup| DBWorker

    %% Hash flows
    EngineP -->|hSet / hDel| Hashes
    BackendC -->|hGet / hGetAll| Hashes

    %% Pub/Sub flows
    EngineP -->|publish| PubSub
    PSBackend -->|subscribe| BackendC
    PubSub -->|subscribe / pSubscribe| WS
```

---

## 2. Redis Streams & Consumer Groups

| Stream Key | Consumer Group | Consumer Name | Purpose | Producers | Consumers |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`engine`** | `engine-consumer-group` | `engine-worker-1` | Ingests trading and collateral commands from REST gateway | `apps/backend` | `apps/engine` |
| **`db-events`** | `db-consumer-group` | `db-worker-1` | Queue for durable PostgreSQL persistence (trades, orders, wallets) | `apps/engine` | `apps/db-events` |

### Stream Configuration & Safety:
* Streams are initialized with `MKSTREAM: true` to automatically instantiate the stream key if missing.
* Consumer loops catch `BUSYGROUP` during setup to ensure idempotency on restarts.
* Consumer loops explicitly catch `NOGROUP` at runtime and automatically recreate the missing group, preventing service hangs if Redis is flushed.

---

## 3. In-Memory State Mirrors (Hashes)

| Hash Key Pattern | Field | Value Schema | Modified By | Read By |
| :--- | :--- | :--- | :--- | :--- |
| `market:${marketId}:depth` | `"data"` | JSON depth snapshot `{ marketId, symbol, bids, asks, lastTradedPrice, timestamp }` | `apps/engine` | `apps/backend` (`GET /market/depth`, `/markets`, `/live`) |
| `market:${marketId}:markPrice` | `"data"` | Mark price string | `apps/engine` | `apps/backend` (`/markets`, `/live`) |
| `market:markPrices` | `${baseToken}` | Latest Binance mark price string per base token | `apps/engine` | `apps/backend` (`/markets`, `/live`) |
| `user:${userId}:balances` | `"data"` | JSON `{ available_bal, locked_bal }` | `apps/engine` | `apps/backend` (`GET /user/live`) |
| `user:${userId}:positions`| `${marketId}` | JSON Position object | `apps/engine` (`hSet` on update, `hDel` on close) | `apps/backend` (`GET /live`) |
| `user:${userId}:open_orders`| `${orderId}`| JSON OpenOrder object (`filledQty`, `status`, `price`, `qty`) | `apps/engine` (`hSet` on place/partial, `hDel` on fill/cancel) | `apps/backend` (`GET /live`, `GET /openOrders`) |
