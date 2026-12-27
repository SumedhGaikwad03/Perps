import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { MM_USER_ID, TAKER_USER_ID } from "common/rate-limit";
import express from "express";
import jwt from "jsonwebtoken";
import { JSON_BODY_LIMIT, MAX_PENDING_LOOPBACK } from "../src/config";
import { authMiddleware } from "../src/middleware/auth";
import {
	clearAllRateLimiters,
	createFixedWindowLimiter,
	createRateLimitMiddleware,
	createTokenBucketLimiter,
	globalApiRateLimit,
	normalizeIp,
	tradingOrderRateLimit,
} from "../src/middleware/rateLimit";
import {
	dispatchLoopback,
	getPendingLoopbackCount,
	handleLoopbackMessage,
	LoopbackOverloadError,
	loopback,
	loopbackClient,
	resetLoopbackShutdownState,
} from "../src/services/loopback";
import { sendError } from "../src/http";

const TEST_JWT_SECRET = "rate-limit-test-jwt-secret";

function createTestServer() {
	const app = express();
	app.set("trust proxy", "loopback");
	app.use(express.json({ limit: JSON_BODY_LIMIT }));

	const tightSignupLimiter = createFixedWindowLimiter({
		maxRequests: 2,
		windowMs: 60_000,
		maxBuckets: 100,
	});
	const tightSignupMiddleware = createRateLimitMiddleware({
		limiter: tightSignupLimiter,
		message: "Too many signup attempts from this IP. Please try again later.",
	});

	app.get("/health", (_req, res) => res.status(200).json({ ok: true }));
	app.use("/api/v1", globalApiRateLimit);
	app.get("/api/v1/health", (_req, res) => res.status(200).json({ ok: true }));
	app.post("/api/v1/signup", tightSignupMiddleware, (_req, res) =>
		res.status(201).json({ ok: true }),
	);
	app.post(
		"/api/v1/order",
		authMiddleware,
		tradingOrderRateLimit,
		(_req, res) => res.status(200).json({ ok: true }),
	);

	app.use(
		(
			err: unknown,
			_req: express.Request,
			res: express.Response,
			_next: express.NextFunction,
		) => {
			if (
				typeof err === "object" &&
				err !== null &&
				(("type" in err &&
					(err as { type?: unknown }).type === "entity.too.large") ||
					("status" in err && (err as { status?: unknown }).status === 413))
			) {
				return sendError(res, 413, "Request body too large");
			}
			if (err instanceof LoopbackOverloadError) {
				res.setHeader("Retry-After", "1");
				return sendError(res, 503, err.message);
			}
			return sendError(res, 500, "Internal Server Error");
		},
	);

	return app;
}

describe("apps/backend rate limiting and DoS guards", () => {
	const originalJwt = process.env.JWT_SECRET;
	const originalRateLimitEnabled = process.env.RATE_LIMIT_ENABLED;

	beforeAll(() => {
		process.env.JWT_SECRET = TEST_JWT_SECRET;
	});

	afterEach(() => {
		clearAllRateLimiters();
		if (originalRateLimitEnabled === undefined) {
			delete process.env.RATE_LIMIT_ENABLED;
		} else {
			process.env.RATE_LIMIT_ENABLED = originalRateLimitEnabled;
		}
		process.env.JWT_SECRET = originalJwt ?? TEST_JWT_SECRET;
	});

	it("enforces bounded fixed-window limits and evicts oldest buckets once maxBuckets is reached", () => {
		const limiter = createFixedWindowLimiter({
			maxRequests: 2,
			windowMs: 60_000,
			maxBuckets: 3,
		});
		const t0 = 1_700_000_000_000;

		expect(limiter.consume("ip-1", t0)).toMatchObject({
			allowed: true,
			remaining: 1,
		});
		expect(limiter.consume("ip-2", t0 + 1)).toMatchObject({
			allowed: true,
			remaining: 1,
		});
		expect(limiter.consume("ip-3", t0 + 2)).toMatchObject({
			allowed: true,
			remaining: 1,
		});
		expect(limiter.size()).toBe(3);

		// Touch ip-1 again so ip-2 becomes LRU head, then insert ip-4.
		expect(limiter.consume("ip-1", t0 + 3)).toMatchObject({
			allowed: true,
			remaining: 0,
		});
		expect(limiter.consume("ip-1", t0 + 4).allowed).toBe(false);
		expect(limiter.consume("ip-4", t0 + 5).allowed).toBe(true);
		expect(limiter.size()).toBe(3);
		// ip-1 stayed tracked & blocked; evicted ip-2 starts fresh.
		expect(limiter.consume("ip-1", t0 + 6).allowed).toBe(false);
		expect(limiter.consume("ip-2", t0 + 7)).toMatchObject({
			allowed: true,
			remaining: 1,
		});
	});

	it("supports bursts and smooth lazy refill via token bucket without window-boundary double spikes", () => {
		const limiter = createTokenBucketLimiter({
			capacity: 5,
			windowMs: 10_000, // 0.5 tokens/sec -> 1 token every 2s
			maxBuckets: 2,
		});
		const t0 = 1_700_000_000_000;

		for (let i = 0; i < 5; i++) {
			expect(limiter.consume("user-a", t0).allowed).toBe(true);
		}
		const blocked = limiter.consume("user-a", t0 + 500);
		expect(blocked.allowed).toBe(false);
		expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(1);

		// After 2000ms from empty, 1 token has refilled (only 1 allowed, not 5).
		expect(limiter.consume("user-a", t0 + 2_500).allowed).toBe(true);
		expect(limiter.consume("user-a", t0 + 2_600).allowed).toBe(false);

		// Inserting > maxBuckets keeps map size capped at 2.
		limiter.consume("user-b", t0 + 2_700);
		limiter.consume("user-c", t0 + 2_800);
		expect(limiter.size()).toBe(2);
	});

	it("normalizes IPv4-mapped IPv6 addresses consistently", () => {
		expect(normalizeIp("::ffff:203.0.113.5")).toBe("203.0.113.5");
		expect(normalizeIp(" 127.0.0.1 ")).toBe("127.0.0.1");
		expect(normalizeIp(undefined)).toBe("unknown");
	});

	it("resolves Caddy X-Forwarded-For per visitor, exempts bots, skips /health, and rejects >32kb payloads", async () => {
		process.env.JWT_SECRET = TEST_JWT_SECRET;
		const app = createTestServer();
		const server = await new Promise<ReturnType<typeof app.listen>>(
			(resolve) => {
				const s = app.listen(0, "127.0.0.1", () => resolve(s));
			},
		);

		try {
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				throw new Error("Expected numeric listen port");
			}
			const baseUrl = `http://127.0.0.1:${addr.port}`;

			// Same Caddy loopback proxy forwarding two distinct client IPs must isolate buckets.
			const r1 = await fetch(`${baseUrl}/api/v1/signup`, {
				method: "POST",
				headers: { "X-Forwarded-For": "203.0.113.10" },
			});
			const r2 = await fetch(`${baseUrl}/api/v1/signup`, {
				method: "POST",
				headers: { "X-Forwarded-For": "203.0.113.10" },
			});
			const r3 = await fetch(`${baseUrl}/api/v1/signup`, {
				method: "POST",
				headers: { "X-Forwarded-For": "203.0.113.10" },
			});
			expect(r1.status).toBe(201);
			expect(r2.status).toBe(201);
			expect(r3.status).toBe(429);
			expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
			expect(r3.headers.get("ratelimit-limit")).toBe("2");
			expect(await r3.json()).toEqual({
				message:
					"Too many signup attempts from this IP. Please try again later.",
			});

			const otherVisitor = await fetch(`${baseUrl}/api/v1/signup`, {
				method: "POST",
				headers: { "X-Forwarded-For": "198.51.100.77" },
			});
			expect(otherVisitor.status).toBe(201);

			// Oversized >32kb JSON payload must fail cleanly with 413 instead of 500.
			const oversized = await fetch(`${baseUrl}/api/v1/signup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Forwarded-For": "198.51.100.77",
				},
				body: JSON.stringify({ data: "x".repeat(40 * 1024) }),
			});
			expect(oversized.status).toBe(413);
			expect(await oversized.json()).toEqual({
				message: "Request body too large",
			});

			// Trading limiter keys by userId and exempts bot accounts even above human capacity.
			const humanToken = jwt.sign({ userId: "trader-1" }, TEST_JWT_SECRET, {
				expiresIn: "1h",
			});
			const mmToken = jwt.sign({ userId: MM_USER_ID }, TEST_JWT_SECRET, {
				expiresIn: "1h",
			});
			const takerToken = jwt.sign({ userId: TAKER_USER_ID }, TEST_JWT_SECRET, {
				expiresIn: "1h",
			});

			for (let i = 0; i < 65; i++) {
				const botRes = await fetch(`${baseUrl}/api/v1/order`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${i % 2 === 0 ? mmToken : takerToken}`,
						"X-Forwarded-For": "203.0.113.10",
					},
				});
				expect(botRes.status).toBe(200);
			}

			for (let i = 0; i < 60; i++) {
				const okOrder = await fetch(`${baseUrl}/api/v1/order`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${humanToken}`,
						"X-Forwarded-For": "198.51.100.88",
					},
				});
				expect(okOrder.status).toBe(200);
			}
			const blockedOrder = await fetch(`${baseUrl}/api/v1/order`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${humanToken}`,
					"X-Forwarded-For": "198.51.100.88",
				},
			});
			expect(blockedOrder.status).toBe(429);

			// /api/v1/health stays exempt.
			const health = await fetch(`${baseUrl}/api/v1/health`, {
				headers: { "X-Forwarded-For": "203.0.113.10" },
			});
			expect(health.status).toBe(200);

			// RATE_LIMIT_ENABLED=false bypasses checks cleanly.
			process.env.RATE_LIMIT_ENABLED = "false";
			const bypassed = await fetch(`${baseUrl}/api/v1/order`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${humanToken}`,
					"X-Forwarded-For": "198.51.100.88",
				},
			});
			expect(bypassed.status).toBe(200);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("sheds excess engine loopback requests with LoopbackOverloadError and HTTP 503", async () => {
		resetLoopbackShutdownState();
		const pendingIds: string[] = [];
		const xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
			async (_stream, _id, fields) => {
				pendingIds.push((fields as { loopbackId: string }).loopbackId);
				return "1-0";
			},
		);

		const inflight: Array<Promise<unknown>> = [];
		try {
			for (let i = 0; i < MAX_PENDING_LOOPBACK; i++) {
				const p = loopback({
					messageType: "ON_RAMP",
					userId: `u-${i}`,
					amount: "10",
				});
				p.catch(() => {});
				inflight.push(p);
			}
			await Promise.resolve();
			expect(getPendingLoopbackCount()).toBe(MAX_PENDING_LOOPBACK);

			await expect(
				loopback({ messageType: "ON_RAMP", userId: "overflow", amount: "10" }),
			).rejects.toBeInstanceOf(LoopbackOverloadError);

			let statusCode = 200;
			let body: unknown;
			const headers: Record<string, string> = {};
			const mockRes = {
				setHeader(name: string, value: string) {
					headers[name] = value;
				},
				status(code: number) {
					statusCode = code;
					return this;
				},
				json(payload: unknown) {
					body = payload;
					return this;
				},
			} as unknown as express.Response;

			const dispatchRes = await dispatchLoopback(mockRes, {
				messageType: "ON_RAMP",
				userId: "overflow",
				amount: "10",
			});
			expect(dispatchRes).toEqual({ ok: false });
			expect(statusCode).toBe(503);
			expect(headers["Retry-After"]).toBe("1");
			expect(body).toEqual({
				message: "Exchange engine is busy. Please retry shortly.",
			});

			for (const id of pendingIds) {
				handleLoopbackMessage(
					JSON.stringify({
						loopbackId: id,
						status: "SUCCESS",
						data: { ok: true },
						error: "",
					}),
				);
			}
			await Promise.all(inflight);
			expect(getPendingLoopbackCount()).toBe(0);
		} finally {
			for (const id of pendingIds) {
				handleLoopbackMessage(
					JSON.stringify({
						loopbackId: id,
						status: "SUCCESS",
						data: { ok: true },
						error: "",
					}),
				);
			}
			await Promise.allSettled(inflight);
			xAddSpy.mockRestore();
		}
	});
});
