// Isolated configuration constants for portfolio demo accounts and cleanup.
export {
	DEMO_CLEANUP_INTERVAL_MS,
	DEMO_INITIAL_MARGIN,
	DEMO_JWT_EXPIRES_IN,
	DEMO_TTL_MS,
	DEMO_USER_PREFIX,
	isDemoUsername,
} from "common";

export const DEMO_RATE_LIMIT_MAX = 5;
export const DEMO_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const DEMO_RATE_LIMIT_MAX_BUCKETS = 5_000;
export const DEMO_CLEANUP_BATCH_SIZE = 50;
