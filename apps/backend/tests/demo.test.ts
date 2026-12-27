import { afterEach, describe, expect, it } from "bun:test";
import { DEMO_INITIAL_MARGIN, DEMO_TTL_MS, isDemoUsername } from "common/demo";
import {
	DEMO_RATE_LIMIT_MAX,
	DEMO_RATE_LIMIT_WINDOW_MS,
} from "../src/demo/config";
import {
	checkDemoRateLimit,
	clearDemoRateLimits,
	createDemoLoginHandler,
} from "../src/demo/routes";
import {
	DemoInitError,
	createDemoAccountSession,
	isDemoExpired,
	sweepExpiredDemoUsers,
} from "../src/demo/service";
import { LoopbackOverloadError } from "../src/services/loopback";

describe("isolated backend demo service", () => {
	afterEach(() => {
		clearDemoRateLimits();
	});

	it("reserves demo_ prefix and detects expired demo accounts safely", () => {
		const now = 1_700_000_000_000;
		expect(isDemoUsername("demo_abc123")).toBe(true);
		expect(isDemoUsername("alice")).toBe(false);

		expect(
			isDemoExpired("demo_abc", new Date(now - DEMO_TTL_MS + 1000), now),
		).toBe(false);
		expect(isDemoExpired("demo_abc", new Date(now - DEMO_TTL_MS), now)).toBe(
			true,
		);
		expect(isDemoExpired("alice", new Date(0), now)).toBe(false);
	});

	it("enforces per-IP rate limits and resets after window expires", () => {
		const t0 = 1_700_000_000_000;
		for (let i = 0; i < DEMO_RATE_LIMIT_MAX; i++) {
			expect(checkDemoRateLimit("203.0.113.10", t0).allowed).toBe(true);
		}
		const blocked = checkDemoRateLimit("203.0.113.10", t0 + 1000);
		expect(blocked.allowed).toBe(false);
		expect(blocked.retryAfterSec).toBeGreaterThan(0);

		expect(checkDemoRateLimit("203.0.113.11", t0 + 1000).allowed).toBe(true);
		expect(
			checkDemoRateLimit("203.0.113.10", t0 + DEMO_RATE_LIMIT_WINDOW_MS + 1)
				.allowed,
		).toBe(true);
	});

	it("creates demo account, credits paper margin via ON_RAMP, and rolls back if ON_RAMP fails", async () => {
		const session = await createDemoAccountSession({
			createUser: async (username) => ({ id: "u-demo-1", username }),
			deleteUserRollback: async () => {},
			hashPassword: async () => "hashed",
			signToken: (userId) => `jwt-${userId}`,
			creditMargin: async (cmd) => {
				expect(cmd).toEqual({
					messageType: "ON_RAMP",
					userId: "u-demo-1",
					amount: DEMO_INITIAL_MARGIN,
				});
				return { status: "SUCCESS", data: { ok: true } };
			},
		});

		expect(session.id).toBe("u-demo-1");
		expect(isDemoUsername(session.username)).toBe(true);
		expect(session.token).toBe("jwt-u-demo-1");
		expect(session.initialMargin).toBe(DEMO_INITIAL_MARGIN);

		let rolledBackId = "";
		await expect(
			createDemoAccountSession({
				createUser: async (username) => ({ id: "u-demo-fail", username }),
				deleteUserRollback: async (id) => {
					rolledBackId = id;
				},
				hashPassword: async () => "hashed",
				signToken: () => "never",
				creditMargin: async () => ({
					status: "REJECTED",
					error: "ENGINE_DOWN",
				}),
			}),
		).rejects.toThrow(DemoInitError);
		expect(rolledBackId).toBe("u-demo-fail");
	});

	it("preserves LoopbackOverloadError Retry-After and maps DemoInitError vs bugs cleanly in demo-login handler", async () => {
		const overloadHeaders: Record<string, string> = {};
		let overloadStatus = 200;
		let overloadBody: unknown;
		const overloadRes = {
			setHeader(k: string, v: string) {
				overloadHeaders[k] = v;
			},
			status(code: number) {
				overloadStatus = code;
				return this;
			},
			json(payload: unknown) {
				overloadBody = payload;
				return this;
			},
		} as unknown as import("express").Response;

		await createDemoLoginHandler(async () => {
			throw new LoopbackOverloadError();
		})({} as import("express").Request, overloadRes);
		expect(overloadStatus).toBe(503);
		expect(overloadHeaders["Retry-After"]).toBe("1");
		expect(overloadBody).toEqual({
			message: "Exchange engine is busy. Please retry shortly.",
		});

		let initStatus = 200;
		let initBody: unknown;
		const initRes = {
			status(code: number) {
				initStatus = code;
				return this;
			},
			json(payload: unknown) {
				initBody = payload;
				return this;
			},
		} as unknown as import("express").Response;
		await createDemoLoginHandler(async () => {
			throw new DemoInitError("ON_RAMP_REJECTED", { cause: "bad" });
		})({} as import("express").Request, initRes);
		expect(initStatus).toBe(503);
		expect(initBody).toEqual({
			message: "Demo trading session could not be initialized right now.",
		});

		await expect(
			createDemoLoginHandler(async () => {
				throw new Error("DB crashed");
			})(
				{} as import("express").Request,
				{} as import("express").Response,
			),
		).rejects.toThrow("DB crashed");
	});

	it("enqueues PURGE_DEMO_USER only for expired demo users when queue is open", async () => {
		const queued: string[] = [];
		const now = 1_700_000_000_000;

		const skipped = await sweepExpiredDemoUsers(
			{
				isQueueReady: () => false,
				findExpiredDemoUsers: async () => [{ id: "demo-1" }],
				enqueuePurge: async (id) => {
					queued.push(id);
				},
			},
			now,
		);
		expect(skipped).toBe(0);
		expect(queued).toEqual([]);

		const seenCutoffs: Date[] = [];
		const count = await sweepExpiredDemoUsers(
			{
				isQueueReady: () => true,
				findExpiredDemoUsers: async (cutoff) => {
					seenCutoffs.push(cutoff);
					return [{ id: "demo-1" }, { id: "demo-2" }];
				},
				enqueuePurge: async (id) => {
					queued.push(id);
				},
			},
			now,
		);
		expect(count).toBe(2);
		expect(queued).toEqual(["demo-1", "demo-2"]);
		expect(seenCutoffs[0]?.getTime()).toBe(now - DEMO_TTL_MS);
	});
});
