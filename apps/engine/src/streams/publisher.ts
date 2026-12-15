import { REDIS_HASH_DATA_FIELD, redisHashKeys } from "common";
import { createClient } from "redis";
import { registerBalanceFlushHook, takeDirtyBalances } from "../state/balances";
import type { DbEventEntry } from "../types";

// Redis client instance used by the engine to publish stream events and pub/sub messages
export const publisher = createClient({ url: process.env.REDIS_URL });

publisher.on("error", (err) => {
  console.error("[Engine Redis Publisher Error]:", err);
});

let balanceFlushScheduled = false;

// Safety-net microtask so standalone balance writes outside flushDbEvents still sync to Redis once per tick
registerBalanceFlushHook(() => {
  if (balanceFlushScheduled) return;
  balanceFlushScheduled = true;
  queueMicrotask(() => {
    balanceFlushScheduled = false;
    void flushDirtyBalances().catch((err) => {
      console.error("Failed to flush dirty balances to Redis:", err);
    });
  });
});

// Flush any pending dirty user balance hashes in a single Redis multi() round-trip
export async function flushDirtyBalances(): Promise<void> {
  if (!publisher.isOpen) return;

  const dirtyBalances = takeDirtyBalances();
  if (dirtyBalances.length === 0) return;

  const tx = publisher.multi();
  for (const [userId, balance] of dirtyBalances) {
    tx.hSet(
      redisHashKeys.userBalances(userId),
      REDIS_HASH_DATA_FIELD,
      JSON.stringify(balance),
    );
  }
  await tx.exec();
}

// Batch db-events and any dirty user balance mirrors together into one atomic Redis multi() call
export async function flushDbEvents(events: DbEventEntry[]): Promise<void> {
  const dirtyBalances = publisher.isOpen ? takeDirtyBalances() : [];
  if (events.length === 0 && dirtyBalances.length === 0) return;

  const tx = publisher.multi();

  for (const ev of events) {
    tx.xAdd("db-events", "*", {
      eventType: ev.eventType,
      payload: JSON.stringify(ev.payload),
    });
  }

  for (const [userId, balance] of dirtyBalances) {
    tx.hSet(
      redisHashKeys.userBalances(userId),
      REDIS_HASH_DATA_FIELD,
      JSON.stringify(balance),
    );
  }

  await tx.exec();
}
