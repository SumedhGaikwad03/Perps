import type { toEngine } from "common";
import { REDIS_HASH_DATA_FIELD, redisHashKeys, redisStreams } from "common/redis";
import { createClient } from "redis";
import { STREAM_KEY, getRedisUrl } from "../config";
import { registerBalanceFlushHook, takeDirtyBalances } from "../state/balances";
import type { DbEventEntry } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";

// Redis client instance used by the engine to publish stream events and pub/sub messages
export const publisher = createClient({ url: getRedisUrl() });

publisher.on("error", (err) => {
  console.error("[Engine Redis Publisher Error]:", err);
});

let balanceFlushScheduled = false;

// Safety-net microtask so standalone balance writes outside flushDbEvents still sync to Redis once per tick
registerBalanceFlushHook(() => {
  if (isEngineReplayMode() || balanceFlushScheduled) return;
  balanceFlushScheduled = true;
  queueMicrotask(() => {
    balanceFlushScheduled = false;
    void flushDirtyBalances().catch((err) => {
      console.error("Failed to flush dirty balances to Redis:", err);
    });
  });
});

// Publish non-blocking Redis Pub/Sub notifications while staying silent during crash-recovery replay
export function publishChannelMessage(
  channel: string,
  payload: string,
  label = "message",
): void {
  if (isEngineReplayMode() || !publisher.isOpen) return;
  publisher.publish(channel, payload).catch((err) => {
    console.error(`Error publishing ${label}:`, err);
  });
}

// Sequence internal engine triggers (Binance ticks, funding timers) through the same ordered Redis stream
export async function enqueueInternalEngineCommand(
  command: toEngine,
): Promise<void> {
  if (!publisher.isOpen) return;
  await publisher.xAdd(STREAM_KEY, "*", {
    loopbackId: "",
    payload: JSON.stringify(command),
  });
}

// Flush any pending dirty user balance hashes in a single Redis multi() round-trip
export async function flushDirtyBalances(): Promise<void> {
  if (isEngineReplayMode() || !publisher.isOpen) return;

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
  if (isEngineReplayMode() || !publisher.isOpen) return;

  const dirtyBalances = takeDirtyBalances();
  if (events.length === 0 && dirtyBalances.length === 0) return;

  const tx = publisher.multi();

  for (const ev of events) {
    tx.xAdd(redisStreams.dbEvents, "*", {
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
