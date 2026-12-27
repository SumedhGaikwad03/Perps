# Request Lifecycle: Synchronous Loopback Over Redis

One of the most critical architectural patterns in the Perps trading platform is the **Synchronous HTTP Loopback Over Redis Streams & Per-Instance Pub/Sub**.

This pattern allows clients to use standard RESTful HTTP semantics (`POST /api/v1/order` returns HTTP 200 with the matching engine execution result) while decoupling the HTTP handler from matching engine execution.

---

## 1. Loopback Architecture and State Machine

The loopback mechanism is implemented in [apps/backend/src/services/loopback.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/backend/src/services/loopback.ts).

### Components:
* **`loopBackResolves`**: An in-memory `Map<string, DeferredPromise>` residing in `apps/backend` (bounded by `MAX_PENDING_LOOPBACK = 500`, shedding overload with HTTP `503`).
* **`DeferredPromise`**: An object containing `{ resolve, reject, timer }`.
* **Stream `engine`**: Stream where the backend queues operations (`xAdd`) for the matching engine.
* **Pub/Sub `pub:backend:<instanceId>`**: Per-backend-instance channel where the matching engine publishes replies back to the originating caller (`replyToBackend`).

```mermaid
stateDiagram-v2
    [*] --> RequestReceived: Client calls POST /order
    RequestReceived --> GenerateLoopbackId: Generate instanceId:uuidv7
    GenerateLoopbackId --> StartTimer: Arm 10,000ms timer & store DeferredPromise
    StartTimer --> XAddEngine: xAdd to 'engine' stream with loopbackId
    
    state EngineExecution {
        [*] --> XReadGroup: Engine consumes command
        XReadGroup --> ExecuteMatch: Matching & Risk Validation
        ExecuteMatch --> PublishReply: Publish to 'pub:backend:<instanceId>'
        PublishReply --> XAckEngine: Engine acks 'engine' stream
    }

    XAddEngine --> EngineExecution: Stream delivery
    
    EngineExecution --> PubSubReply: Backend receives Pub/Sub message
    PubSubReply --> LookupMap: Lookup loopbackId in Map
    
    state ResolutionChoice <<choice>>
    LookupMap --> ResolutionChoice
    
    ResolutionChoice --> ResolvePromise: status == "SUCCESS"
    ResolutionChoice --> RejectBusiness: status == "REJECTED"
    ResolutionChoice --> RejectError: status == "ERROR"
    
    ResolvePromise --> ClearTimer: clearTimeout & delete from Map
    RejectBusiness --> ClearTimer
    RejectError --> ClearTimer
    
    ClearTimer --> ReturnHTTP: Return HTTP 200 or 400
    ReturnHTTP --> [*]

    StartTimer --> TimeoutTriggered: 10,000ms elapsed without reply
    TimeoutTriggered --> RejectTimeout: Reject with timeout Error
    RejectTimeout --> Return500: Return HTTP 500 Gateway Timeout
    Return500 --> [*]
```

---

## 2. Detailed Step-by-Step Code Walkthrough

### Step A: Client Request & ID Generation
When a client hits an endpoint requiring engine execution (e.g., `POST /api/v1/order`), the controller invokes `loopback(command)`:
```typescript
// apps/backend/src/services/loopback.ts
export function loopback(message: toEngine): Promise<EngineLoopbackReply> {
  if (loopBackResolves.size >= MAX_PENDING_LOOPBACK) {
    return Promise.reject(new LoopbackOverloadError());
  }

  return new Promise((resolve, reject) => {
    const loopbackId = `${INSTANCE_ID}:${randomUUIDv7()}`;
    const timer = setTimeout(() => {
      const timedOut = takePending(loopbackId);
      timedOut?.reject(new Error(`Engine loopback timed out after ${LOOPBACK_TIMEOUT_MS}ms for id ${loopbackId}`));
    }, LOOPBACK_TIMEOUT_MS);

    loopBackResolves.set(loopbackId, { resolve, reject, timer });

    loopbackClient.xAdd("engine", "*", { loopbackId, payload: JSON.stringify(message) })
      .catch((error) => {
        const failed = takePending(loopbackId);
        failed?.reject(error);
      });
  });
}
```

### Step B: Engine Ingestion & Processing
The engine worker consumes the message using consumer group `engine-consumer-group`, executes matching/risk rules under `withEngineLock`, and publishes the reply directly to the originating backend instance via [replies.ts](file:///c:/Users/777su/Desktop/Perps_Project/Perps/apps/engine/src/streams/replies.ts):
```typescript
await publisher.publish(
  redisPubChannels.backend(instanceId),
  JSON.stringify({ loopbackId, status: "SUCCESS", data: result, error: "" }),
);
await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, entry.id);
```

### Step C: Backend Response Dequeue & HTTP Resolution
`initLoopback()` subscribes once to `pub:backend:${INSTANCE_ID}` and handles incoming JSON messages in `handleLoopbackMessage()`:
- Extracts `loopbackId`, clears the watchdog timer via `takePending(loopbackId)`, and resolves/rejects the exact caller Promise (`"SUCCESS"` vs `"REJECTED"` vs `"ERROR"`).
