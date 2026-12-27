import { Router, type Request, type Response } from "express";
import { sendError, trySendKnownHttpError } from "../http";
import {
	createFixedWindowLimiter,
	createRateLimitMiddleware,
} from "../middleware/rateLimit";
import {
	DEMO_RATE_LIMIT_MAX,
	DEMO_RATE_LIMIT_MAX_BUCKETS,
	DEMO_RATE_LIMIT_WINDOW_MS,
} from "./config";
import { DemoInitError, createDemoAccountSession } from "./service";

export const demoRateLimiter = createFixedWindowLimiter({
	maxRequests: DEMO_RATE_LIMIT_MAX,
	windowMs: DEMO_RATE_LIMIT_WINDOW_MS,
	maxBuckets: DEMO_RATE_LIMIT_MAX_BUCKETS,
});

export function clearDemoRateLimits(): void {
	demoRateLimiter.clear();
}

export function checkDemoRateLimit(
	clientKey: string,
	nowMs = Date.now(),
): { allowed: boolean; retryAfterSec: number } {
	const result = demoRateLimiter.consume(clientKey, nowMs);
	return {
		allowed: result.allowed,
		retryAfterSec: result.retryAfterSec,
	};
}

export const demoRouter = Router();

const demoLoginRateLimit = createRateLimitMiddleware({
	limiter: demoRateLimiter,
	message:
		"Too many demo accounts created from this IP. Please try again shortly.",
});

export function createDemoLoginHandler(
	createSession: typeof createDemoAccountSession = createDemoAccountSession,
) {
	return async (_req: Request, res: Response) => {
		try {
			const session = await createSession();
			return res.status(201).json(session);
		} catch (err) {
			if (trySendKnownHttpError(res, err)) return;
			if (err instanceof DemoInitError) {
				console.error("[Demo Login Error]", err);
				return sendError(
					res,
					503,
					"Demo trading session could not be initialized right now.",
				);
			}
			throw err;
		}
	};
}

demoRouter.post("/demo-login", demoLoginRateLimit, createDemoLoginHandler());
