# WebSocket API Specification

File: [apps/ws/index.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/ws/index.ts) · Contract: [packages/common/ws-protocol.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/packages/common/ws-protocol.ts)

The WebSocket Service provides low-latency, bidirectional streaming for real-time market data (L2 depth ladders, trades, mark prices) and private trader execution reports (order updates, cancellations, RAM snapshots).

---

## 1. Connection Endpoint & Handshake

* **URL**: `ws://localhost:3001` (or `ws://localhost:3001?token=<JWT>`)
* **Handshake Authentication**: If a query parameter `?token=<JWT>` is appended during the HTTP upgrade handshake, the socket is immediately verified and bound to that `userId`.

### Initial Connection Message (Server $\to$ Client)
Upon successful connection, the server sends a connection confirmation:
```json
{
  "type": "connected",
  "id": "a92c30df-9011-4230-b1a1-cf518a99201a"
}
```

---

## 2. Client-to-Server Message Types (Inbound)

### A. In-Socket Authentication (`auth`)
Upgrades an unauthenticated or reconnected socket session to an authenticated state.
```json
{
  "action": "auth",
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```
* **Success Response**: `{ "type": "authenticated", "userId": "..." }` (followed by an initial `USER_SNAPSHOT`)
* **Failure Response**: `{ "type": "error", "message": "token not valid" }`

### B. Channel Subscription (`subscribe`)
Subscribes the socket to one or more real-time channels.
```json
{
  "action": "subscribe",
  "channels": ["depth:BTC_USDC", "trades:BTC_USDC"]
}
```
* **Server Confirmation**: `{ "type": "subscribed", "channels": ["depth:BTC_USDC", "trades:BTC_USDC"] }`
* **Special Behavior on `depth:*` and `markPrice:*`**: The server immediately queries Redis Hashes (`market:<target>:depth` or `market:<target>:markPrice` / `market:markPrices`) and pushes the latest cached snapshot to the client so quiet markets render immediately.

### C. Channel Unsubscription (`unsubscribe`)
Removes the socket from specified channels.
```json
{
  "action": "unsubscribe",
  "channels": ["depth:BTC_USDC"]
}
```
* **Server Confirmation**: `{ "type": "unsubscribe", "channels": ["depth:BTC_USDC"] }`

### D. Heartbeat (`ping`)
Keeps client connections alive across NAT gateways and proxies.
```json
{
  "action": "ping"
}
```
* **Server Response**: `{ "type": "pong" }`

---

## 3. Server-to-Client Message Types (Outbound)

### A. Market Depth Update (`channel: depth:<symbol|marketId>`)
Emitted whenever an order is inserted, partially filled, completely filled, or cancelled (debounced at 25ms in `apps/engine`).
```json
{
  "channel": "depth:BTC_USDC",
  "data": {
    "marketId": "019318a0-2f94-7128-b0cf-53e30f146a05",
    "symbol": "BTC_USDC",
    "lastTradedPrice": "91250.5",
    "markPrice": "91252.0",
    "fundingRate": "0.0001",
    "bids": [
      ["91250.0", "1.450"],
      ["91240.0", "0.850"]
    ],
    "asks": [
      ["91260.0", "0.500"],
      ["91275.0", "2.100"]
    ],
    "timestamp": 1732316400123
  }
}
```

### B. Public Trade Print (`channel: trades:<symbol|marketId>`)
Emitted on every matching execution.
```json
{
  "channel": "trades:BTC_USDC",
  "data": {
    "marketId": "019318a0-2f94-7128-b0cf-53e30f146a05",
    "symbol": "BTC_USDC",
    "fills": [
      {
        "price": "91250.0",
        "qty": "0.5",
        "makerOrderId": "...",
        "makerUserId": "...",
        "makerUserLeverage": "5",
        "makerMarginToRealase": "0"
      }
    ],
    "timestamp": 1732316400125
  }
}
```

### C. Mark Price Update (`channel: markPrice:<baseToken|symbol|marketId>`)
Emitted on Binance ticker updates and cached snapshot replay.
```json
{
  "channel": "markPrice:BTC",
  "data": {
    "baseToken": "BTC",
    "markPrice": "91252.0",
    "timestamp": 1732316400126
  }
}
```

### D. Private User Notification (`channel: <userId>`)
Streamed only to authenticated sockets associated with that user ID (forwarded from Redis `pub:user:<userId>` or pushed on connect/auth).

#### Full User Snapshot (`USER_SNAPSHOT`):
```json
{
  "channel": "019318b7-6b22-7f32-843e-a4d32029c011",
  "data": {
    "eventType": "USER_SNAPSHOT",
    "balances": { "available_bal": "9550.0", "locked_bal": "450.0" },
    "positions": [],
    "openOrders": []
  }
}
```

#### Order Update (`ORDER_UPDATE`):
```json
{
  "channel": "019318b7-6b22-7f32-843e-a4d32029c011",
  "data": {
    "eventType": "ORDER_UPDATE",
    "orderId": "01934c90-5011-739c-8512-ab18593a9218",
    "status": "FILLED",
    "executeQty": "1",
    "remaningQty": "0"
  }
}
```

#### Order Cancellation Report (`ORDER_CANCELLED`):
```json
{
  "channel": "019318b7-6b22-7f32-843e-a4d32029c011",
  "data": {
    "eventType": "ORDER_CANCELLED",
    "orderId": "01934c90-5011-739c-8512-ab18593a9218",
    "marketId": "019318a0-2f94-7128-b0cf-53e30f146a05",
    "status": "CANCELLED"
  }
}
```
