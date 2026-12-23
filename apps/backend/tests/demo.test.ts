import { afterEach, describe, expect, it } from "bun:test";
import { DEMO_INITIAL_MARGIN, DEMO_TTL_MS, isDemoUsername } from "common";
import {
	DEMO_RATE_LIMIT_MAX,
	DEMO_RATE_LIMIT_WINDOW_MS,
} from "../src/demo/config";
import {
	checkDemoRateLimit,
	clearDemoRateLimits,
	createDemoAccountSession,
	isDemoExpired,
	sweepExpiredDemoUsers,
} from "../src/demo/service";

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
		).rejects.toThrow("ENGINE_DOWN");
		expect(rolledBackId).toBe("u-demo-fail");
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
