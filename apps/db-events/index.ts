// Redis stream consumer for persisting batched engine events into PostgreSQL.
import { getErrorMessage } from "common/errors";
import { disconnectDb, prisma, requireDb } from "db";
import { createClient } from "redis";
import { processStreamBatch } from "./src/batcher";
import {
  BATCH_BLOCK_MS,
  BATCH_COUNT,
  CONSUMER_GROUP,
  RETRY_BACKOFF_MS,
  STREAM_KEY,
  TX_TIMEOUT_MS,
  WORKER_NAME,
  getRedisUrl,
} from "./src/config";

const redis = createClient({ url: getRedisUrl() });
redis.on("error", (err) => {
  console.error("[db-worker] Redis client error:", err);
});

let isShuttingDown = false;

// compares Redis Stream IDs ("<ms>-<seq>") numerically so -10 > -9
function compareStreamIds(a: string, b: string): number {
  const [aMsStr = "0", aSeqStr = "0"] = a.split("-");
  const [bMsStr = "0", bSeqStr = "0"] = b.split("-");
  const aMs = Number(aMsStr);
  const bMs = Number(bMsStr);
  if (aMs !== bMs) return aMs - bMs;
  return Number(aSeqStr) - Number(bSeqStr);
}

function getMaxStreamId(currentMax: string, ids: ReadonlyArray<string>): string {
  let maxId = currentMax;
  for (const id of ids) {
    if (!maxId || compareStreamIds(id, maxId) > 0) {
      maxId = id;
    }
  }
  return maxId;
}

async function ensureConsumerGroup(): Promise<void> {
  try {
    await redis.xGroupCreate(STREAM_KEY, CONSUMER_GROUP, "0", {
      MKSTREAM: true,
    });
  } catch (error: unknown) {
    if (!getErrorMessage(error).includes("BUSYGROUP")) {
      throw error;
    }
  }
}

async function closeRedis(): Promise<void> {
  if (!redis.isOpen) return;
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

async function runWorkerLoop(): Promise<void> {
  // always drain unacked PEL entries on startup before reading new ">" entries
  let drainingPending = true;
  let lastAckedId = "";
  const retryCounts = new Map<string, number>();

  while (!isShuttingDown) {
    try {
      const readId = drainingPending ? "0" : ">";
      const readOptions = drainingPending
        ? { COUNT: BATCH_COUNT }
        : { BLOCK: BATCH_BLOCK_MS, COUNT: BATCH_COUNT };

      const response = await redis.xReadGroup(
        CONSUMER_GROUP,
        WORKER_NAME,
        [{ key: STREAM_KEY, id: readId }],
        readOptions,
      );

      const streamEntries = response?.[0]?.messages;
      if (!streamEntries || streamEntries.length === 0) {
        if (drainingPending) {
          drainingPending = false;
        }
        continue;
      }

      const { ackIds, hadFailure } = await processStreamBatch(
        prisma,
        streamEntries,
        retryCounts,
      );

      if (ackIds.length > 0) {
        await redis.xAck(STREAM_KEY, CONSUMER_GROUP, ackIds);
        lastAckedId = getMaxStreamId(lastAckedId, ackIds);
      }

      if (hadFailure) {
        drainingPending = true;
        await Bun.sleep(RETRY_BACKOFF_MS);
      } else if (!drainingPending && lastAckedId) {
        // PEL is empty, so trimming older entries strictly below lastAckedId is safe (redis types threshold as number)
        await redis.xTrim(
          STREAM_KEY,
          "MINID",
          lastAckedId as unknown as number,
        );
      }
    } catch (loopError: unknown) {
      if (isShuttingDown) break;
      console.error("[db-worker] Unexpected stream loop error:", loopError);

      if (getErrorMessage(loopError).includes("NOGROUP")) {
        try {
          await ensureConsumerGroup();
          console.log("[db-worker] Recreated db-consumer-group");
        } catch (groupErr: unknown) {
          console.error("[db-worker] Failed to recreate consumer group:", groupErr);
        }
      }

      drainingPending = true;
      await Bun.sleep(RETRY_BACKOFF_MS);
    }
  }
}

async function startWorker(): Promise<void> {
  requireDb();
  await redis.connect();
  await ensureConsumerGroup();
  console.log(
    `[db-worker] Listening on stream "${STREAM_KEY}" (group: ${CONSUMER_GROUP})`,
  );

  const workerPromise = runWorkerLoop();

  let shutdownStarted = false;
  const shutdown = async (signal: string) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    isShuttingDown = true;
    console.log(`[db-worker] Received ${signal}, shutting down...`);

    await Promise.race([
      workerPromise,
      Bun.sleep(TX_TIMEOUT_MS + BATCH_BLOCK_MS),
    ]);
    await closeRedis();
    await disconnectDb();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await workerPromise;
}

startWorker().catch((err) => {
  console.error("[db-worker] Fatal startup error:", err);
  process.exit(1);
});
