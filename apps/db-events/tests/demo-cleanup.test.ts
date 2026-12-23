import { describe, expect, it } from "bun:test";
import type { Prisma } from "db";
import { persistBatch } from "../src/batcher";
import { coalesceStreamBatch } from "../src/coalesce";
import { handleDemoUserPurged } from "../src/handlers/demo";
import type { DbTxRunner } from "../src/types";

describe("isolated demo db-events cleanup", () => {
	it("coalesces and supersedes earlier wallet/position snapshots for purged demo user", async () => {
		const calls: string[] = [];

		const plan = coalesceStreamBatch([
			{
				id: "1-0",
				message: {
					eventType: "WALLET_UPDATE",
					payload: JSON.stringify({
						userId: "demo-1",
						amountAvail: "25000",
						amountLocked: "0",
					}),
				},
			},
			{
				id: "2-0",
				message: {
					eventType: "POSITION_UPDATED",
					payload: JSON.stringify({
						userId: "demo-1",
						marketId: "mkt-btc",
						size: "0",
						entryPrice: "0",
						leverage: "5",
						liquidationPrice: null,
					}),
				},
			},
			{
				id: "3-0",
				message: {
					eventType: "DEMO_USER_PURGED",
					payload: JSON.stringify({ userId: "demo-1" }),
				},
			},
		]);

		expect(plan.walletLatest.size).toBe(0);
		expect(plan.positionLatest.size).toBe(0);
		expect(plan.structuralEvents).toHaveLength(1);

		const mockTx = {
			user: {
				findUnique: async () => {
					calls.push("user.findUnique");
					return { id: "demo-1", username: "demo_abc123" };
				},
				deleteMany: async () => {
					calls.push("user.deleteMany");
					return { count: 1 };
				},
			},
			position: {
				deleteMany: async () => {
					calls.push("position.deleteMany");
					return { count: 1 };
				},
			},
			wallet: {
				deleteMany: async () => {
					calls.push("wallet.deleteMany");
					return { count: 1 };
				},
				upsert: async () => {
					calls.push("wallet.upsert");
					return {};
				},
			},
			order: {
				deleteMany: async () => {
					calls.push("order.deleteMany");
					return { count: 1 };
				},
			},
			fill: {
				count: async () => {
					calls.push("fill.count");
					return 0;
				},
			},
		} as unknown as Prisma.TransactionClient;

		const mockDb: DbTxRunner = {
			async $transaction(fn) {
				return fn(mockTx);
			},
		};

		const ackIds = await persistBatch(mockDb, plan);
		expect(ackIds).toEqual(["3-0", "1-0", "2-0"]);
		expect(calls).not.toContain("wallet.upsert");
		expect(calls).toEqual([
			"user.findUnique",
			"position.deleteMany",
			"wallet.deleteMany",
			"order.deleteMany",
			"fill.count",
			"user.deleteMany",
		]);
	});

	it("never touches non-demo accounts and preserves User when fills exist", async () => {
		let deletedUser = false;
		let deletedWallet = false;

		const realTx = {
			user: {
				findUnique: async () => ({ id: "real-1", username: "alice" }),
				deleteMany: async () => {
					deletedUser = true;
					return { count: 1 };
				},
			},
			wallet: {
				deleteMany: async () => {
					deletedWallet = true;
					return { count: 1 };
				},
			},
		} as unknown as Prisma.TransactionClient;

		await handleDemoUserPurged(realTx, { userId: "real-1" });
		expect(deletedUser).toBe(false);
		expect(deletedWallet).toBe(false);

		const tradedDemoTx = {
			user: {
				findUnique: async () => ({ id: "demo-2", username: "demo_xyz" }),
				deleteMany: async () => {
					deletedUser = true;
					return { count: 1 };
				},
			},
			position: { deleteMany: async () => ({ count: 1 }) },
			wallet: {
				deleteMany: async () => {
					deletedWallet = true;
					return { count: 1 };
				},
			},
			order: { deleteMany: async () => ({ count: 1 }) },
			fill: { count: async () => 2 },
		} as unknown as Prisma.TransactionClient;

		await handleDemoUserPurged(tradedDemoTx, { userId: "demo-2" });
		expect(deletedWallet).toBe(true);
		expect(deletedUser).toBe(false);
	});
});
