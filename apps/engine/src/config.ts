import { getRedisUrl } from "common/env";
import { redisStreams } from "common/redis";

export { getRedisUrl };
export const STREAM_KEY = redisStreams.engine;
export const ENGINE_GROUP = "engine-consumer-group";
export const WORKER_NAME = "engine-worker-1";

export {
  DEFAULT_MMR,
  DEFAULT_MMR as DefaultMrr,
  INSURANCE_FUND_USER_ID,
} from "common/trading";
export const fundingRate_poller = 60 * 60 * 1000;
export const SNAPSHOT_INTERVAL_MS = 5 * 60 * 1000;
export const STREAM_RETRY_BACKOFF_MS = 1000;
// 0.02% (2 bps) small fee cut per fill that goes straight into the exchange reserve
export const DEFAULT_TRADE_FEE_RATE = 0.0002;

export const DEFAULT_BINANCE_FEED_MAP: Record<string, string> = {
  btcusdt: "BTC",
  ethusdt: "ETH",
  solusdt: "SOL",
};

// Console formatting codes
export const RESET = "\x1b[0m";
export const BRIGHT = "\x1b[1m";
export const CYAN = "\x1b[36m";
export const GREEN = "\x1b[32m";
export const MAGENTA = "\x1b[35m";
export const YELLOW = "\x1b[33m";
export const RED = "\x1b[31m";
