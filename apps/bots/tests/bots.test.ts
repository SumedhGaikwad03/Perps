import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import jwt from "jsonwebtoken";
import {
	ExchangeClient,
	roundToIncrement,
} from "../src/client";
import {
	getBotTokens,
	getJwtSecret,
	MM_CONFIG,
	MM_USER_ID,
	TAKER_USER_ID,
} from "../src/config";
import {
	type ActiveQuote,
	buildQuoteTasks,
	MarketMakerBot,
} from "../src/marketMaker";
import { TakerBot } from "../src/takerBot";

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

	it("rounds prices and quantities using Decimal including scientific-notation increments", () => {
		expect(roundToIncrement(91250.4, "1", 1)).toBe("91250");
		expect(roundToIncrement(3124.26, "0.1", 0.1)).toBe("3124.3");
		expect(roundToIncrement(0.0346, "0.001", 0.001)).toBe("0.035");
		expect(roundToIncrement(-0.0001, "0.001", 0.001)).toBe("0.000");
		expect(roundToIncrement(1.23456, "1e-4", 0.0001)).toBe("1.2346");
		expect(roundToIncrement("0.00015", "1e-4", 0.0001)).toBe("0.0002");
		expect(roundToIncrement(10.3, "invalid", 0.5)).toBe("10.5");
		expect(roundToIncrement(Number.NaN, "0.01", 0.01)).toBe("0.00");
	});

	it("plans pure bid/ask ladder tasks and skips unchanged resting quotes", () => {
		const activeBids = new Map<number, ActiveQuote>();
		const activeAsks = new Map<number, ActiveQuote>();

		const initial = buildQuoteTasks({
			centerPrice: 100_000,
			tickSize: "1",
			stepSize: "0.001",
			baseQty: 0.15,
			activeBids,
			activeAsks,
			levels: 3,
			baseSpreadPercent: 0.001,
			levelSpacing: 0.001,
		});

		expect(initial).toHaveLength(6);
		expect(initial[0]).toEqual({
			level: 1,
			side: "BID",
			targetPrice: "99950",
			targetQty: "0.150",
			oldQuote: undefined,
		});
		expect(initial[1]).toEqual({
			level: 1,
			side: "ASK",
			targetPrice: "100050",
			targetQty: "0.150",
			oldQuote: undefined,
		});
		expect(initial[2]?.targetQty).toBe("0.188");

		// populate level 1 bid at exact target price -> should be skipped on next plan
		activeBids.set(1, { id: "b1", price: "99950" });
		activeBids.set(2, { id: "b2", price: "99800" }); // drifted from 99850
		const next = buildQuoteTasks({
			centerPrice: 100_000,
			tickSize: "1",
			stepSize: "0.001",
			baseQty: 0.15,
			activeBids,
			activeAsks,
			levels: 3,
			baseSpreadPercent: 0.001,
			levelSpacing: 0.001,
		});

		expect(next).toHaveLength(5);
		expect(next.find((t) => t.side === "BID" && t.level === 1)).toBeUndefined();
		expect(next.find((t) => t.side === "BID" && t.level === 2)?.oldQuote).toEqual({
			id: "b2",
			price: "99800",
		});
	});

	it("deduplicates concurrent /user/live polls and invalidates cache on placeOrder and cancelOrder", async () => {
		const client = new ExchangeClient("tok");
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
							balances: { available_bal: String(liveHits * 100), locked_bal: "0" },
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
			return {
				data: { orderId: "ord-1", succes: true },
				status: 200,
				statusText: "OK",
				headers: {},
				config,
			};
		};
		client.api.defaults.adapter = adapter;

		const [a, b] = await Promise.all([
			client.getLiveState(15_000),
			client.getLiveState(15_000),
		]);
		const c = await client.getLiveState(15_000);

		expect(liveHits).toBe(1);
		expect(a?.balances?.available_bal).toBe("100");
		expect(b?.balances?.available_bal).toBe("100");
		expect(c?.balances?.available_bal).toBe("100");

		// placeOrder invalidates cache -> next getLiveState(15_000) hits backend
		await client.placeOrder({
			marketId: "mkt-btc",
			side: "BID",
			orderType: "LIMIT",
			price: "50000",
			qty: "0.1",
		});
		const d = await client.getLiveState(15_000);
		expect(liveHits).toBe(2);
		expect(d?.balances?.available_bal).toBe("200");

		// cancelOrder invalidates cache -> next getLiveState(15_000) hits backend
		await client.cancelOrder("ord-1", "mkt-btc", "BID");
		const e = await client.getLiveState(15_000);
		expect(liveHits).toBe(3);
		expect(e?.balances?.available_bal).toBe("300");
	});

	it("flattens inventory above maxInventoryQty snapped to stepSize and ignores non-finite balances", async () => {
		const client = new ExchangeClient("tok");
		const calls: Array<{ url: string; data: unknown }> = [];
		let orderSeq = 0;
		let availStr = "NaN";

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
							balances: { available_bal: availStr, locked_bal: "0" },
							postions: [
								{
									marketId: "mkt-btc",
									qty: `-${MM_CONFIG.maxInventoryQty + 5.12349}`,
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
		// Non-finite available_bal must not trigger bogus onRamp refill
		expect(onRamps).toHaveLength(0);
		expect(exits).toEqual([
			{
				url: "/exitPosition",
				data: {
					marketId: "mkt-btc",
					qty: "80.123",
				},
			},
		]);
		expect(mm.getActiveQuoteCounts()).toEqual({
			bids: MM_CONFIG.levels,
			asks: MM_CONFIG.levels,
		});

		// Verify TakerBot.selfHeal also guards non-finite available_bal
		availStr = "not-a-number";
		const takerClient = new ExchangeClient("tok");
		const takerCalls: string[] = [];
		takerClient.api.defaults.adapter = async (
			config: InternalAxiosRequestConfig,
		) => {
			takerCalls.push(config.url ?? "");
			if (config.url === "/user/live") {
				return {
					data: {
						data: {
							balances: { available_bal: availStr, locked_bal: "0" },
						},
					},
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			return { data: { orderId: "t-ok" }, status: 200, statusText: "OK", headers: {}, config };
		};
		const taker = new TakerBot(takerClient, "mkt-btc", "BTC_USDC", "0.001");
		for (let i = 0; i < 25; i++) {
			await taker.executeTrade();
		}
		expect(takerCalls.includes("/onRamp")).toBe(false);
	});

	it("skips < 6 bps noise when all levels exist, replenishes immediately on missing level, and replays pendingPrice", async () => {
		const client = new ExchangeClient("tok");
		const placedPrices: Array<{ side: string; price: string }> = [];
		let orderSeq = 0;
		let delayFirstOrderMs = 0;

		client.api.defaults.adapter = async (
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
				if (delayFirstOrderMs > 0) {
					const wait = delayFirstOrderMs;
					delayFirstOrderMs = 0;
					await Bun.sleep(wait);
				}
				orderSeq++;
				placedPrices.push({ side: payload.side, price: payload.price });
				return {
					data: { orderId: `ord-${orderSeq}`, result: { status: "OPEN" } },
					status: 200,
					statusText: "OK",
					headers: {},
					config,
				};
			}
			return { data: { succes: true }, status: 200, statusText: "OK", headers: {}, config };
		};

		const mm = new MarketMakerBot(
			client,
			"mkt-btc",
			"BTC_USDC",
			"BTC",
			"1",
			"0.001",
			0.15,
		);

		// 1. Initial quote populates all 7 bids + 7 asks (14 orders)
		await mm.onMarkPriceUpdate(100_000);
		expect(placedPrices).toHaveLength(14);
		expect(mm.getActiveQuoteCounts()).toEqual({ bids: 7, asks: 7 });

		// 2. Small 2 bps move (< 6 bps threshold) with all levels active does NOT churn
		await mm.onMarkPriceUpdate(100_020);
		expect(placedPrices).toHaveLength(14);

		// 3. Reactive fill removes one bid -> immediate replenishment on next tick even at 0 bps drift
		mm.onOrderClosed("ord-1");
		expect(mm.getActiveQuoteCounts()).toEqual({ bids: 6, asks: 7 });
		await mm.onMarkPriceUpdate(100_000);
		expect(placedPrices).toHaveLength(15);
		expect(mm.getActiveQuoteCounts()).toEqual({ bids: 7, asks: 7 });

		// 4. Sharp move queued while isProcessing is true gets drained in finally
		placedPrices.length = 0;
		delayFirstOrderMs = 25;
		const inFlight = mm.onMarkPriceUpdate(101_000);
		// Wait briefly so first cycle enters async /order placement before sending queued ticks
		await Bun.sleep(5);
		await mm.onMarkPriceUpdate(102_000);
		await mm.onMarkPriceUpdate(105_000);
		await inFlight;

		// Final resting quotes must reflect queued 105_000 tick, not stale 101_000
		const lastPlacedBid = placedPrices
			.filter((p) => p.side === "BID")
			.map((p) => Number(p.price));
		expect(Math.max(...lastPlacedBid)).toBe(104_958);
	});

	it("does not store immediately-filled crossing quotes and still cancels replaced old quotes", async () => {
		const client = new ExchangeClient("tok");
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
		const client = new ExchangeClient("tok");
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
