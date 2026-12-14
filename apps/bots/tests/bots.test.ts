import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import jwt from "jsonwebtoken";
import { ExchangeClient, roundToIncrement } from "../client";
import {
	getBotTokens,
	getJwtSecret,
	MM_CONFIG,
	MM_USER_ID,
	TAKER_USER_ID,
} from "../config";
import { MarketMakerBot } from "../marketMaker";
import { TakerBot } from "../takerBot";

const TEST_SECRET = "bots-unit-test-secret";

describe("apps/bots unit tests", () => {
	const originalSecret = process.env.JWT_SECRET;

	beforeAll(() => {
		process.env.JWT_SECRET = TEST_SECRET;
	});

	afterEach(() => {
		process.env.JWT_SECRET = TEST_SECRET;
	});

	afterAll(() => {
		if (originalSecret === undefined) {
			delete process.env.JWT_SECRET;
		} else {
			process.env.JWT_SECRET = originalSecret;
		}
	});

	it("validates JWT_SECRET lazily and mints tokens for both bots", () => {
		delete process.env.JWT_SECRET;
		expect(() => getJwtSecret()).toThrow(
			"JWT_SECRET environment variable is required",
		);

		process.env.JWT_SECRET = TEST_SECRET;
		const { mmToken, takerToken } = getBotTokens();
		const decodedMm = jwt.verify(mmToken, TEST_SECRET) as { userId: string };
		const decodedTaker = jwt.verify(takerToken, TEST_SECRET) as {
			userId: string;
		};
		expect(decodedMm.userId).toBe(MM_USER_ID);
		expect(decodedTaker.userId).toBe(TAKER_USER_ID);
	});

	it("rounds prices and quantities cleanly to tickSize and stepSize", () => {
		expect(roundToIncrement(91250.4, "1", 1)).toBe("91250");
		expect(roundToIncrement(3124.26, "0.1", 0.1)).toBe("3124.3");
		expect(roundToIncrement(0.0346, "0.001", 0.001)).toBe("0.035");
		expect(roundToIncrement(-0.0001, "0.001", 0.001)).toBe("0.000");
		expect(roundToIncrement(10, "invalid", 0.5)).toBe("10");
	});

	it("deduplicates concurrent /user/live polls and caches within TTL across markets", async () => {
		const client = new ExchangeClient("tok", MM_USER_ID);
		let liveHits = 0;

		const adapter: AxiosAdapter = async (
			config: InternalAxiosRequestConfig,
		) => {
			if (config.url === "/user/live") {
				liveHits++;
				await Bun.sleep(10);
				return {
					data: {
						data: {
							balances: { available_bal: "1000000", locked_bal: "0" },
							postions: [],
							openOrders: [],
						},
					},
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			throw new Error(`Unexpected call: ${config.url}`);
		};
		client.api.defaults.adapter = adapter;

		const [a, b] = await Promise.all([
			client.getLiveState(15_000),
			client.getLiveState(15_000),
		]);
		const c = await client.getLiveState(15_000);

		expect(liveHits).toBe(1);
		expect(a?.balances?.available_bal).toBe("1000000");
		expect(b?.balances?.available_bal).toBe("1000000");
		expect(c?.balances?.available_bal).toBe("1000000");
	});

	it("flattens inventory above maxInventoryQty even when balance is healthy", async () => {
		const client = new ExchangeClient("tok", MM_USER_ID);
		const calls: Array<{ url: string; data: unknown }> = [];
		let orderSeq = 0;

		const adapter: AxiosAdapter = async (
			config: InternalAxiosRequestConfig,
		) => {
			const payload =
				typeof config.data === "string" ? JSON.parse(config.data) : config.data;
			calls.push({ url: config.url ?? "", data: payload });

			if (config.url === "/user/live") {
				return {
					data: {
						data: {
							balances: { available_bal: "5000000", locked_bal: "0" },
							postions: [
								{
									marketId: "mkt-btc",
									qty: String(-(MM_CONFIG.maxInventoryQty + 5)),
								},
							],
							openOrders: [],
						},
					},
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			if (config.url === "/order") {
				orderSeq++;
				return {
					data: { orderId: `ord-${orderSeq}`, result: { status: "OPEN" } },
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			return {
				data: { ok: true },
				status: 200,
				statusText: "OK",
				headers: {},
				config,
			};
		};
		client.api.defaults.adapter = adapter;

		const mm = new MarketMakerBot(
			client,
			"mkt-btc",
			"BTC_USDC",
			"BTC",
			"1",
			"0.001",
			0.15,
		);
		await mm.onMarkPriceUpdate(90_000);

		const exits = calls.filter((c) => c.url === "/exitPosition");
		const onRamps = calls.filter((c) => c.url === "/onRamp");
		expect(onRamps).toHaveLength(0);
		expect(exits).toEqual([
			{
				url: "/exitPosition",
				data: {
					marketId: "mkt-btc",
					qty: String(MM_CONFIG.maxInventoryQty + 5),
				},
			},
		]);
		expect(mm.getActiveQuoteCounts()).toEqual({
			bids: MM_CONFIG.levels,
			asks: MM_CONFIG.levels,
		});
	});

	it("does not store immediately-filled crossing quotes and still cancels replaced old quotes", async () => {
		const client = new ExchangeClient("tok", MM_USER_ID);
		const cancelledIds: string[] = [];
		let orderSeq = 0;
		let fillNextLevel1Bid = false;
		let filledOneBid = false;

		const adapter: AxiosAdapter = async (
			config: InternalAxiosRequestConfig,
		) => {
			const payload =
				typeof config.data === "string" ? JSON.parse(config.data) : config.data;

			if (config.url === "/user/live") {
				return {
					data: {
						data: {
							balances: { available_bal: "5000000", locked_bal: "0" },
							postions: [],
							openOrders: [],
						},
					},
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			if (config.url === "/order") {
				orderSeq++;
				const id = `ord-${orderSeq}`;
				const isCrossingBid =
					fillNextLevel1Bid && !filledOneBid && payload.side === "BID";
				if (isCrossingBid) {
					filledOneBid = true;
				}
				return {
					data: {
						orderId: id,
						result: { status: isCrossingBid ? "FILLED" : "OPEN" },
					},
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			if (config.url?.startsWith("/order/")) {
				cancelledIds.push(config.url.replace("/order/", ""));
				return {
					data: { succes: true },
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			return { data: {}, status: 200, statusText: "OK", headers: {}, config };
		};
		client.api.defaults.adapter = adapter;

		const mm = new MarketMakerBot(
			client,
			"mkt-btc",
			"BTC_USDC",
			"BTC",
			"1",
			"0.001",
			0.15,
		);
		await mm.onMarkPriceUpdate(50_000);
		expect(mm.getActiveQuoteCounts()).toEqual({
			bids: MM_CONFIG.levels,
			asks: MM_CONFIG.levels,
		});

		// Reactive WS removal of one resting bid
		mm.onOrderClosed("ord-1");
		expect(mm.getActiveQuoteCounts()).toEqual({
			bids: MM_CONFIG.levels - 1,
			asks: MM_CONFIG.levels,
		});

		// Price jumps up enough to trigger requote; level-1 replacement bid fills immediately
		orderSeq = 0;
		fillNextLevel1Bid = true;
		await mm.onMarkPriceUpdate(51_000);

		// Retreating asks were pre-cancelled, old bids were cancelled after placement, and filled bid wasn't recorded
		expect(cancelledIds.length).toBeGreaterThan(0);
		expect(mm.getActiveQuoteCounts()).toEqual({
			bids: MM_CONFIG.levels - 1,
			asks: MM_CONFIG.levels,
		});
	});

	it("places step-rounded TakerBot market orders and stops timers cleanly", async () => {
		const client = new ExchangeClient("tok", TAKER_USER_ID);
		const placed: Array<Record<string, unknown>> = [];

		client.api.defaults.adapter = async (
			config: InternalAxiosRequestConfig,
		) => {
			if (config.url === "/order") {
				const payload =
					typeof config.data === "string"
						? JSON.parse(config.data)
						: config.data;
				placed.push(payload);
			}
			return {
				data: { orderId: "t1" },
				status: 200,
				statusText: "OK",
				headers: {},
				config,
			};
		};

		const taker = new TakerBot(client, "mkt-btc", "BTC_USDC", "0.001");
		await taker.executeTrade();

		expect(placed).toHaveLength(1);
		expect(placed[0]?.orderType).toBe("MARKET");
		expect(placed[0]?.marketId).toBe("mkt-btc");
		expect(String(placed[0]?.qty)).toMatch(/^\d+\.\d{3}$/);

		taker.start();
		taker.stop();
	});
});
