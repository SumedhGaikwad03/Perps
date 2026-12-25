// Shared rate-limit & bot-exemption primitives used across backend, ws, and bots.

export const MM_USER_ID = "bot_market_maker";
export const TAKER_USER_ID = "bot_retail_taker";

export const EXEMPT_BOT_USER_IDS = new Set<string>([MM_USER_ID, TAKER_USER_ID]);

export interface TokenBucketState {
	tokens: number;
	lastRefillMs: number;
}

export interface TokenBucketStepResult {
	allowed: boolean;
	nextState: TokenBucketState;
	remaining: number;
	resetAfterSec: number;
	retryAfterSec: number;
}

export function isExemptBotUser(userId: string | undefined): boolean {
	return Boolean(userId && EXEMPT_BOT_USER_IDS.has(userId));
}

export function isRateLimitEnabled(): boolean {
	const env = (
		globalThis as { process?: { env?: Record<string, string | undefined> } }
	).process?.env;
	const raw = env?.RATE_LIMIT_ENABLED?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "off";
}

export function normalizeIp(rawIp: string | undefined): string {
	const trimmed = rawIp?.trim();
	if (!trimmed) return "unknown";
	if (trimmed.startsWith("::ffff:")) {
		return trimmed.slice("::ffff:".length) || "unknown";
	}
	return trimmed;
}

/**
 * Pure lazy-refill token bucket step so backend routes and WebSocket sockets
 * share exact refill math without spawning background interval timers.
 */
export function stepTokenBucket(
	existing: TokenBucketState | undefined,
	capacity: number,
	windowMs: number,
	nowMs = Date.now(),
): TokenBucketStepResult {
	const refillPerMs = capacity / windowMs;
	let currentTokens = capacity;

	if (existing) {
		const elapsedMs = Math.max(0, nowMs - existing.lastRefillMs);
		currentTokens = Math.min(
			capacity,
			existing.tokens + elapsedMs * refillPerMs,
		);
	}

	if (currentTokens < 1) {
		const neededMs = (1 - currentTokens) / refillPerMs;
		const fullMs = (capacity - currentTokens) / refillPerMs;
		return {
			allowed: false,
			nextState: { tokens: currentTokens, lastRefillMs: nowMs },
			remaining: 0,
			resetAfterSec: Math.max(1, Math.ceil(fullMs / 1000)),
			retryAfterSec: Math.max(1, Math.ceil(neededMs / 1000)),
		};
	}

	const nextTokens = currentTokens - 1;
	const fullMs = (capacity - nextTokens) / refillPerMs;
	return {
		allowed: true,
		nextState: { tokens: nextTokens, lastRefillMs: nowMs },
		remaining: Math.floor(nextTokens),
		resetAfterSec: Math.max(0, Math.ceil(fullMs / 1000)),
		retryAfterSec: 0,
	};
}
