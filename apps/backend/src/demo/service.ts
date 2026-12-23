import { randomUUIDv7 } from "bun";
import type { toEngine } from "common";
import { prisma } from "db";
import jwt from "jsonwebtoken";
import { ENGINE_STREAM_KEY, getJwtSecret } from "../config";
import { isLoopbackRejected, loopback, loopbackClient } from "../services/loopback";
import type { EngineLoopbackReply } from "../types";
import {
	DEMO_CLEANUP_BATCH_SIZE,
	DEMO_CLEANUP_INTERVAL_MS,
	DEMO_INITIAL_MARGIN,
	DEMO_JWT_EXPIRES_IN,
	DEMO_RATE_LIMIT_MAX,
	DEMO_RATE_LIMIT_WINDOW_MS,
	DEMO_TTL_MS,
	DEMO_USER_PREFIX,
	isDemoUsername,
} from "./config";

interface RateBucket {
	count: number;
	resetAt: number;
}

const demoRateBuckets = new Map<string, RateBucket>();
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
let isSweepRunning = false;

export function clearDemoRateLimits(): void {
	demoRateBuckets.clear();
}

export function isDemoExpired(
	username: string,
	createdAt: Date,
	nowMs = Date.now(),
): boolean {
	if (!isDemoUsername(username)) return false;
	return nowMs - createdAt.getTime() >= DEMO_TTL_MS;
}

export function checkDemoRateLimit(
	clientKey: string,
	nowMs = Date.now(),
): { allowed: boolean; retryAfterSec: number } {
	// Prune expired buckets opportunistically so the map stays bounded.
	for (const [key, bucket] of demoRateBuckets.entries()) {
		if (bucket.resetAt <= nowMs) {
			demoRateBuckets.delete(key);
		}
	}

	const existing = demoRateBuckets.get(clientKey);
	if (!existing || existing.resetAt <= nowMs) {
		demoRateBuckets.set(clientKey, {
			count: 1,
			resetAt: nowMs + DEMO_RATE_LIMIT_WINDOW_MS,
		});
		return { allowed: true, retryAfterSec: 0 };
	}

	if (existing.count >= DEMO_RATE_LIMIT_MAX) {
		return {
			allowed: false,
			retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
		};
	}

	existing.count += 1;
	return { allowed: true, retryAfterSec: 0 };
}

export function buildDemoUsername(): string {
	return `${DEMO_USER_PREFIX}${randomUUIDv7().replace(/-/g, "").slice(0, 12)}`;
}

export interface DemoSessionDeps {
	createUser: (username: string, passwordHash: string) => Promise<{
		id: string;
		username: string;
	}>;
	deleteUserRollback: (userId: string) => Promise<void>;
	hashPassword: (raw: string) => Promise<string>;
	signToken: (userId: string) => string;
	creditMargin: (cmd: toEngine) => Promise<EngineLoopbackReply>;
}

const defaultDemoSessionDeps: DemoSessionDeps = {
	createUser: (username, passwordHash) =>
		prisma.user.create({
			data: {
				username,
				password: passwordHash,
				wallet: {
					create: {
						amountAvail: "0",
						amountLocked: "0",
					},
				},
			},
			select: { id: true, username: true },
		}),
	deleteUserRollback: async (userId) => {
		await prisma.wallet.deleteMany({ where: { userId } });
		await prisma.user.deleteMany({ where: { id: userId } });
	},
	hashPassword: (raw) => Bun.password.hash(raw),
	signToken: (userId) =>
		jwt.sign({ userId }, getJwtSecret(), { expiresIn: DEMO_JWT_EXPIRES_IN }),
	creditMargin: (cmd) => loopback(cmd),
};

export async function createDemoAccountSession(
	deps: DemoSessionDeps = defaultDemoSessionDeps,
): Promise<{
	id: string;
	username: string;
	token: string;
	initialMargin: string;
}> {
	const username = buildDemoUsername();
	const passwordHash = await deps.hashPassword(randomUUIDv7());
	const user = await deps.createUser(username, passwordHash);

	try {
		const reply = await deps.creditMargin({
			messageType: "ON_RAMP",
			userId: user.id,
			amount: DEMO_INITIAL_MARGIN,
		});

		if (isLoopbackRejected(reply)) {
			throw new Error(reply.error || "Failed to credit demo margin");
		}
	} catch (err) {
		await deps.deleteUserRollback(user.id).catch((rollbackErr) => {
			console.error("[Demo] Rollback failed after ON_RAMP error:", rollbackErr);
		});
		throw err;
	}

	const token = deps.signToken(user.id);
	return {
		id: user.id,
		username: user.username,
		token,
		initialMargin: DEMO_INITIAL_MARGIN,
	};
}

export interface DemoCleanupDeps {
	findExpiredDemoUsers: (cutoff: Date) => Promise<Array<{ id: string }>>;
	enqueuePurge: (userId: string) => Promise<unknown>;
	isQueueReady: () => boolean;
}

const defaultDemoCleanupDeps: DemoCleanupDeps = {
	findExpiredDemoUsers: (cutoff) =>
		prisma.user.findMany({
			where: {
				username: { startsWith: DEMO_USER_PREFIX },
				createdAt: { lt: cutoff },
				OR: [
					{ wallet: { isNot: null } },
					{ positions: { some: {} } },
					{
						orders: {
							some: {
								maker_fills: { none: {} },
								taker_fills: { none: {} },
							},
						},
					},
					{
						AND: [
							{ maker_fills: { none: {} } },
							{ taker_fills: { none: {} } },
						],
					},
				],
			},
			select: { id: true },
			take: DEMO_CLEANUP_BATCH_SIZE,
		}),
	enqueuePurge: (userId) =>
		loopbackClient.xAdd(ENGINE_STREAM_KEY, "*", {
			loopbackId: "",
			payload: JSON.stringify({
				messageType: "PURGE_DEMO_USER",
				userId,
			} satisfies toEngine),
		}),
	isQueueReady: () => loopbackClient.isOpen,
};

export async function sweepExpiredDemoUsers(
	deps: DemoCleanupDeps = defaultDemoCleanupDeps,
	nowMs = Date.now(),
): Promise<number> {
	if (!deps.isQueueReady()) return 0;

	const cutoff = new Date(nowMs - DEMO_TTL_MS);
	const expiredUsers = await deps.findExpiredDemoUsers(cutoff);

	let queuedCount = 0;
	for (const user of expiredUsers) {
		await deps.enqueuePurge(user.id);
		queuedCount += 1;
	}

	return queuedCount;
}

export function startDemoCleanupWorker(): void {
	if (cleanupTimer) return;

	const runSweep = async () => {
		if (isSweepRunning) return;
		isSweepRunning = true;
		try {
			const count = await sweepExpiredDemoUsers();
			if (count > 0) {
				console.log(`[Demo Cleanup] Enqueued ${count} expired demo account(s)`);
			}
		} catch (err) {
			console.error("[Demo Cleanup] Sweep failed:", err);
		} finally {
			isSweepRunning = false;
		}
	};

	// Run an initial non-blocking sweep shortly after boot, then once per hour.
	setTimeout(() => {
		void runSweep();
	}, 10_000).unref?.();

	cleanupTimer = setInterval(() => {
		void runSweep();
	}, DEMO_CLEANUP_INTERVAL_MS);
	cleanupTimer.unref?.();
}

export function stopDemoCleanupWorker(): void {
	if (!cleanupTimer) return;
	clearInterval(cleanupTimer);
	cleanupTimer = null;
}
