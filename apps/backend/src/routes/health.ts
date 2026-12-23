import { prisma } from "db";
import { Router } from "express";
import { redisClient } from "../services/redis";

export const healthRouter = Router();

export interface HealthDependencies {
	checkPostgres: () => Promise<unknown>;
	checkRedis: () => Promise<unknown>;
}

export async function evaluateHealth(deps: HealthDependencies): Promise<{
	ok: boolean;
	postgres: "up" | "down";
	redis: "up" | "down";
}> {
	const [pgRes, redisRes] = await Promise.allSettled([
		deps.checkPostgres(),
		deps.checkRedis(),
	]);

	const postgres = pgRes.status === "fulfilled" ? "up" : "down";
	const redis = redisRes.status === "fulfilled" ? "up" : "down";

	return {
		ok: postgres === "up" && redis === "up",
		postgres,
		redis,
	};
}

healthRouter.get("/health", async (_req, res) => {
	const status = await evaluateHealth({
		checkPostgres: () => prisma.$queryRaw`SELECT 1`,
		checkRedis: () => redisClient.ping(),
	});

	return res.status(status.ok ? 200 : 503).json({
		success: status.ok,
		...status,
		timestamp: Date.now(),
	});
});
