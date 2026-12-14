// Redis stream consumer for persisting batched engine events into PostgreSQL.
import { getErrorMessage } from "common";
import { createClient } from "redis";
import { processStreamBatch } from "./src/batcher";

const redis = createClient({ url: process.env.REDIS_URL });

const STREAM_KEY = "db-events";
const CONSUMER_GROUP = "db-consumer-group";
const WORKER_NAME = "db-worker-1";

async function ensureConsumerGroup(): Promise<void> {
  try {
    await redis.xGroupCreate(STREAM_KEY, CONSUMER_GROUP, "0", {
      MKSTREAM: true,
    });
    console.log(
      `db worker is now running with the key as ${STREAM_KEY} and with group ${CONSUMER_GROUP}`,
    );
  } catch (error: unknown) {
    if (!getErrorMessage(error).includes("BUSYGROUP")) {
      throw error;
    }
    console.log("DB consumer group already exists");
  }
}

async function startWorker(): Promise<void> {
  await redis.connect();
  console.log("The redis client is connected here ");

  await ensureConsumerGroup();

  while (true) {
    try {
      const response = await redis.xReadGroup(
        CONSUMER_GROUP,
        WORKER_NAME,
        [{ key: STREAM_KEY, id: ">" }],
        {
          BLOCK: 2000,
          COUNT: 100, // pull bigger batches so bot fill bursts dont choke db persistence bro
        },
      );

      const streamEntries = response?.[0]?.messages;
      if (!streamEntries || streamEntries.length === 0) {
        continue;
      }

      const ackIds = await processStreamBatch(streamEntries);
      if (ackIds.length > 0) {
        await redis.xAck(STREAM_KEY, CONSUMER_GROUP, ackIds);
      }
    } catch (loopError: unknown) {
      console.error("there was an unexpected stream error as ", loopError);
      if (getErrorMessage(loopError).includes("NOGROUP")) {
        try {
          await ensureConsumerGroup();
          console.log("Successfully recreated db-consumer-group");
        } catch (groupErr: unknown) {
          console.error("Failed to re-create db group:", groupErr);
        }
      }
    }
  }
}

startWorker().catch((err) => {
  console.error("fatal startup error broo", err);
  process.exit(1);
});
