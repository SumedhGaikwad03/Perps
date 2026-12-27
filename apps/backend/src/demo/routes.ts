import { Router } from "express";
import { sendError, trySendKnownHttpError } from "../http";
import { createRateLimitMiddleware } from "../middleware/rateLimit";
import {
	DemoInitError,
	createDemoAccountSession,
	demoRateLimiter,
} from "./service";

export const demoRouter = Router();

const demoLoginRateLimit = createRateLimitMiddleware({
	limiter: demoRateLimiter,
	message:
		"Too many demo accounts created from this IP. Please try again shortly.",
});

demoRouter.post("/demo-login", demoLoginRateLimit, async (_req, res) => {
	try {
		const session = await createDemoAccountSession();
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
});
