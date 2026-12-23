import { Router } from "express";
import { sendError } from "../validation";
import { checkDemoRateLimit, createDemoAccountSession } from "./service";

export const demoRouter = Router();

demoRouter.post("/demo-login", async (req, res) => {
	const clientKey = req.ip || req.socket.remoteAddress || "unknown";
	const limit = checkDemoRateLimit(clientKey);
	if (!limit.allowed) {
		res.setHeader("Retry-After", String(limit.retryAfterSec));
		return sendError(
			res,
			429,
			"Too many demo accounts created from this IP. Please try again shortly.",
		);
	}

	try {
		const session = await createDemoAccountSession();
		return res.status(201).json(session);
	} catch (err) {
		console.error("[Demo Login Error]", err);
		return sendError(
			res,
			503,
			"Demo trading session could not be initialized right now.",
		);
	}
});
