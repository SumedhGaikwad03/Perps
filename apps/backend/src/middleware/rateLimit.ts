import {
	EXEMPT_BOT_USER_IDS,
	isExemptBotUser,
	isRateLimitEnabled,
	normalizeIp,
	stepTokenBucket,
	type TokenBucketState,
} from "common/rate-limit";
import type { NextFunction, Request, Response } from "express";
import {
	getAuthenticatedUserId,
	setAuthenticatedUserId,
	verifyJwtFromRequest,
} from "./auth";

export {
	EXEMPT_BOT_USER_IDS,
	isExemptBotUser,
	isRateLimitEnabled,
	normalizeIp,
};

export interface RateLimitConsumeResult {
	allowed: boolean;
	limit: number;
	remaining: number;
	resetAfterSec: number;
	retryAfterSec: number;
}

export interface RateLimiter {
	readonly limit: number;
	readonly windowMs: number;
	consume: (key: string, nowMs?: number) => RateLimitConsumeResult;
	clear: () => void;
	size: () => number;
}

export interface FixedWindowOptions {
	maxRequests: number;
	windowMs: number;
	maxBuckets?: number;
}

export interface TokenBucketOptions {
	capacity: number;
	windowMs: number;
	maxBuckets?: number;
}

export const DEFAULT_MAX_BUCKETS = 10_000;

export function getClientIp(req: Request): string {
	return normalizeIp(req.ip || req.socket?.remoteAddress);
}

export function isExemptBotRequest(req: Request): boolean {
	const existingUserId = getAuthenticatedUserId(req);
	if (existingUserId && isExemptBotUser(existingUserId)) return true;
	const tokenUserId = verifyJwtFromRequest(req);
	if (tokenUserId && isExemptBotUser(tokenUserId)) {
		setAuthenticatedUserId(req, tokenUserId);
		return true;
	}
	return false;
}

// Keep JS Map in insertion/LRU order so stale cleanup and capacity eviction stay O(1) amortized.
function touchAndBoundMap<T>(
	map: Map<string, T>,
	key: string,
	value: T,
	maxBuckets: number,
	isExpired: (entry: T) => boolean,
): void {
	if (map.has(key)) {
		map.delete(key);
		map.set(key, value);
		return;
	}

	if (map.size >= maxBuckets) {
		let scanned = 0;
		for (const [oldestKey, oldestVal] of map.entries()) {
			if (isExpired(oldestVal) || map.size >= maxBuckets) {
				map.delete(oldestKey);
			}
			scanned += 1;
			if (map.size < maxBuckets || scanned >= 16) {
				break;
			}
		}

		while (map.size >= maxBuckets) {
			const headKey = map.keys().next().value;
			if (headKey === undefined) break;
			map.delete(headKey);
		}
	}

	map.set(key, value);
}

interface FixedBucket {
	count: number;
	resetAt: number;
}

/**
 * Bounded fixed-window counter limiter.
 * Best for strict cooldown routes (/signup, /signin, /demo-login, /admin).
 */
export function createFixedWindowLimiter(
	options: FixedWindowOptions,
): RateLimiter {
	const { maxRequests, windowMs, maxBuckets = DEFAULT_MAX_BUCKETS } = options;
	const buckets = new Map<string, FixedBucket>();

	return {
		limit: maxRequests,
		windowMs,
		consume(key: string, nowMs = Date.now()): RateLimitConsumeResult {
			const existing = buckets.get(key);
			if (!existing || existing.resetAt <= nowMs) {
				const fresh: FixedBucket = { count: 1, resetAt: nowMs + windowMs };
				touchAndBoundMap(
					buckets,
					key,
					fresh,
					maxBuckets,
					(entry) => entry.resetAt <= nowMs,
				);
				return {
					allowed: true,
					limit: maxRequests,
					remaining: Math.max(0, maxRequests - 1),
					resetAfterSec: Math.max(1, Math.ceil(windowMs / 1000)),
					retryAfterSec: 0,
				};
			}

			const resetAfterSec = Math.max(
				1,
				Math.ceil((existing.resetAt - nowMs) / 1000),
			);

			if (existing.count >= maxRequests) {
				touchAndBoundMap(
					buckets,
					key,
					existing,
					maxBuckets,
					(entry) => entry.resetAt <= nowMs,
				);
				return {
					allowed: false,
					limit: maxRequests,
					remaining: 0,
					resetAfterSec,
					retryAfterSec: resetAfterSec,
				};
			}

			existing.count += 1;
			touchAndBoundMap(
				buckets,
				key,
				existing,
				maxBuckets,
				(entry) => entry.resetAt <= nowMs,
			);
			return {
				allowed: true,
				limit: maxRequests,
				remaining: Math.max(0, maxRequests - existing.count),
				resetAfterSec,
				retryAfterSec: 0,
			};
		},
		clear() {
			buckets.clear();
		},
		size() {
			return buckets.size;
		},
	};
}

/**
 * Bounded lazy-refill token bucket limiter.
 * Allows short legitimate UI bursts while smoothing sustained request floods.
 */
export function createTokenBucketLimiter(
	options: TokenBucketOptions,
): RateLimiter {
	const { capacity, windowMs, maxBuckets = DEFAULT_MAX_BUCKETS } = options;
	const refillPerMs = capacity / windowMs;
	const buckets = new Map<string, TokenBucketState>();

	const isFullBucketExpired = (entry: TokenBucketState, nowMs: number) =>
		entry.lastRefillMs + windowMs <= nowMs &&
		entry.tokens + (nowMs - entry.lastRefillMs) * refillPerMs >= capacity;

	return {
		limit: capacity,
		windowMs,
		consume(key: string, nowMs = Date.now()): RateLimitConsumeResult {
			const step = stepTokenBucket(buckets.get(key), capacity, windowMs, nowMs);
			touchAndBoundMap(buckets, key, step.nextState, maxBuckets, (entry) =>
				isFullBucketExpired(entry, nowMs),
			);

			return {
				allowed: step.allowed,
				limit: capacity,
				remaining: step.remaining,
				resetAfterSec: step.resetAfterSec,
				retryAfterSec: step.retryAfterSec,
			};
		},
		clear() {
			buckets.clear();
		},
		size() {
			return buckets.size;
		},
	};
}

export interface RateLimitMiddlewareOptions {
	limiter: RateLimiter;
	message: string;
	keyGenerator?: (req: Request) => string;
	skip?: (req: Request) => boolean;
}

export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions) {
	const {
		limiter,
		message,
		keyGenerator = (req) => `ip:${getClientIp(req)}`,
		skip,
	} = options;

	return (req: Request, res: Response, next: NextFunction) => {
		if (!isRateLimitEnabled() || skip?.(req)) {
			return next();
		}

		const key = keyGenerator(req);
		const result = limiter.consume(key);

		res.setHeader("RateLimit-Limit", String(result.limit));
		res.setHeader("RateLimit-Remaining", String(result.remaining));
		res.setHeader("RateLimit-Reset", String(result.resetAfterSec));

		if (!result.allowed) {
			res.setHeader("Retry-After", String(result.retryAfterSec));
			return res.status(429).json({ message });
		}

		return next();
	};
}

// --- Shared route tier limiters configured for single/split VM protection ---
export const globalApiLimiter = createTokenBucketLimiter({
	capacity: 240,
	windowMs: 60_000,
	maxBuckets: 10_000,
});

export const signupLimiter = createFixedWindowLimiter({
	maxRequests: 5,
	windowMs: 15 * 60_000,
	maxBuckets: 5_000,
});

export const signinLimiter = createFixedWindowLimiter({
	maxRequests: 15,
	windowMs: 5 * 60_000,
	maxBuckets: 5_000,
});

export const tradingOrderLimiter = createTokenBucketLimiter({
	capacity: 60,
	windowMs: 10_000,
	maxBuckets: 10_000,
});

export const collateralLimiter = createTokenBucketLimiter({
	capacity: 10,
	windowMs: 60_000,
	maxBuckets: 10_000,
});

export const marketReadLimiter = createTokenBucketLimiter({
	capacity: 90,
	windowMs: 60_000,
	maxBuckets: 10_000,
});

export const userReadLimiter = createTokenBucketLimiter({
	capacity: 60,
	windowMs: 60_000,
	maxBuckets: 10_000,
});

export const adminActionLimiter = createFixedWindowLimiter({
	maxRequests: 20,
	windowMs: 5 * 60_000,
	maxBuckets: 2_000,
});

export const globalApiRateLimit = createRateLimitMiddleware({
	limiter: globalApiLimiter,
	message: "Too many requests. Please slow down and try again shortly.",
	skip: (req) =>
		req.method === "OPTIONS" ||
		req.path === "/health" ||
		isExemptBotRequest(req),
});

export const signupRateLimit = createRateLimitMiddleware({
	limiter: signupLimiter,
	message: "Too many signup attempts from this IP. Please try again later.",
});

export const signinRateLimit = createRateLimitMiddleware({
	limiter: signinLimiter,
	message: "Too many sign-in attempts from this IP. Please try again shortly.",
});

export const tradingOrderRateLimit = createRateLimitMiddleware({
	limiter: tradingOrderLimiter,
	message: "Order rate limit exceeded. Please slow down and try again.",
	keyGenerator: (req) => {
		const userId = getAuthenticatedUserId(req);
		return userId ? `user:${userId}` : `ip:${getClientIp(req)}`;
	},
	skip: (req) => isExemptBotUser(getAuthenticatedUserId(req) ?? undefined),
});

export const collateralRateLimit = createRateLimitMiddleware({
	limiter: collateralLimiter,
	message: "Too many deposit or withdrawal requests. Please wait a moment.",
	keyGenerator: (req) => {
		const userId = getAuthenticatedUserId(req);
		return userId ? `user:${userId}` : `ip:${getClientIp(req)}`;
	},
	skip: (req) => isExemptBotUser(getAuthenticatedUserId(req) ?? undefined),
});

export const marketReadRateLimit = createRateLimitMiddleware({
	limiter: marketReadLimiter,
	message: "Too many market data requests. Please slow down.",
	skip: (req) => isExemptBotRequest(req),
});

export const userReadRateLimit = createRateLimitMiddleware({
	limiter: userReadLimiter,
	message: "Too many account requests. Please slow down.",
	keyGenerator: (req) => {
		const userId = getAuthenticatedUserId(req);
		return userId ? `user:${userId}` : `ip:${getClientIp(req)}`;
	},
	skip: (req) => isExemptBotUser(getAuthenticatedUserId(req) ?? undefined),
});

export const adminActionRateLimit = createRateLimitMiddleware({
	limiter: adminActionLimiter,
	message: "Too many admin requests from this IP.",
});

export function clearAllRateLimiters(): void {
	globalApiLimiter.clear();
	signupLimiter.clear();
	signinLimiter.clear();
	tradingOrderLimiter.clear();
	collateralLimiter.clear();
	marketReadLimiter.clear();
	userReadLimiter.clear();
	adminActionLimiter.clear();
}
