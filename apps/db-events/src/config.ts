import { DEFAULT_REDIS_URL, getRedisUrl } from "common/env";
import { redisStreams } from "common/redis";

export { DEFAULT_REDIS_URL, getRedisUrl };
export const STREAM_KEY = redisStreams.dbEvents;
export const CONSUMER_GROUP = "db-consumer-group";
export const WORKER_NAME = "db-worker-1";

export const BATCH_BLOCK_MS = 2_000;
export const BATCH_COUNT = 100;
export const RETRY_BACKOFF_MS = 1_000;
export const MAX_ENTRY_RETRIES = 3;

export const TX_MAX_WAIT_MS = 5_000;
export const TX_TIMEOUT_MS = 15_000;
