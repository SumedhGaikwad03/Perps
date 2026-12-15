export const STREAM_KEY = "db-events";
export const CONSUMER_GROUP = "db-consumer-group";
export const WORKER_NAME = "db-worker-1";

export const BATCH_BLOCK_MS = 2_000;
export const BATCH_COUNT = 100;
export const RETRY_BACKOFF_MS = 1_000;
export const MAX_ENTRY_RETRIES = 3;

export const TX_MAX_WAIT_MS = 5_000;
export const TX_TIMEOUT_MS = 15_000;

export const DEFAULT_REDIS_URL = "redis://localhost:6379";

export function getRedisUrl(): string {
  return process.env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;
}
