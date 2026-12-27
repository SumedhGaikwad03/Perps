import { DEMO_TTL_MS, isDemoUsername } from "common/demo";

// Isolated configuration constants and pure TTL helper for portfolio demo accounts.
export {
	DEMO_CLEANUP_INTERVAL_MS,
	DEMO_INITIAL_MARGIN,
	DEMO_JWT_EXPIRES_IN,
	DEMO_TTL_MS,
	DEMO_USER_PREFIX,
	isDemoUsername,
} from "common/demo";

export const DEMO_RATE_LIMIT_MAX = 5;
export const DEMO_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const DEMO_RATE_LIMIT_MAX_BUCKETS = 5_000;
export const DEMO_CLEANUP_BATCH_SIZE = 50;

export function isDemoExpired(
	username: string,
	createdAt: Date,
	nowMs = Date.now(),
): boolean {
	if (!isDemoUsername(username)) return false;
	return nowMs - createdAt.getTime() >= DEMO_TTL_MS;
}
