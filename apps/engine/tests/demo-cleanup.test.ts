import { afterEach, describe, expect, it } from "bun:test";
import { purgeDemoUserState } from "../src/demo/cleanup";
import {
	clearBalances,
	getBalance,
	setBalance,
	takeDirtyBalances,
} from "../src/state/balances";
import {
	clearOpenOrders,
	getUserOpenOrdersSnapshot,
	MirrorOpenOrder,
} from "../src/state/openOrders";
import { clearOrderBooks, setOrderBook } from "../src/state/orderbooks";
import {
	clearPositions,
	getPosition,
	setPosition,
} from "../src/state/positions";
import { clearMarkPrices, setMarkPrice } from "../src/state/prices";
import type { OrderBook } from "../src/types";

function resetAllState(): void {
	clearOrderBooks();
	clearBalances();
	clearPositions();
	clearOpenOrders();
	clearMarkPrices();
}

describe("isolated demo cleanup handler (@redundant)", () => {
	afterEach(() => {
		resetAllState();
	});

	it("cancels resting orders, reverses open position against counterparty, clears demo RAM, and queues DEMO_USER_PURGED", async () => {
		const marketId = "mkt-btc";
		const demoId = "demo-user-1";
		const mmId = "bot_market_maker";

		const book: OrderBook = {
			marketId,
			symbol: "BTC_USDC",
			baseToken: "BTC",
			tickSize: "1",
			stepSize: "0.001",
			lastTradedPrice: "90000",
			asks: new Map(),
			bids: new Map([
				[
					"89900",
					{
						price: "89900",
						totalQty: "1",
						orders: [
							{
								orderId: "mm-bid-1",
								originalOrderId: "mm-bid-1",
								userId: mmId,
								marketId,
								side: "BID",
								price: "89900",
								qty: "1",
								filledQty: "0",
								leverage: "5",
								lockedMargin: "17980",
								reduceOnly: false,
								timeInForce: "GTC",
							},
						],
					},
				],
				[
					"88000",
					{
						price: "88000",
						totalQty: "0.5",
						orders: [
							{
								orderId: "demo-bid-1",
								originalOrderId: "demo-bid-1",
								userId: demoId,
								marketId,
								side: "BID",
								price: "88000",
								qty: "0.5",
								filledQty: "0",
								leverage: "5",
								lockedMargin: "8800",
								reduceOnly: false,
								timeInForce: "GTC",
							},
						],
					},
				],
			]),
		};

		setOrderBook(marketId, book);
		setMarkPrice("BTC", "90000");

		setBalance(mmId, { available_bal: "100000", locked_bal: "17980" });
		setBalance(demoId, { available_bal: "5000", locked_bal: "8800" });

		MirrorOpenOrder({
			orderId: "mm-bid-1",
			userId: mmId,
			marketId,
			side: "BID",
			orderType: "LIMIT",
			reduceOnly: false,
			price: "89900",
			qty: "1",
			leverage: "5",
		});
		MirrorOpenOrder({
			orderId: "demo-bid-1",
			userId: demoId,
			marketId,
			side: "BID",
			orderType: "LIMIT",
			reduceOnly: false,
			price: "88000",
			qty: "0.5",
			leverage: "5",
		});

		setPosition(`${demoId}:${marketId}`, {
			userId: demoId,
			marketId,
			baseToken: "BTC",
			side: "LONG",
			qty: "0.2",
			entryPrice: "89000",
			leverage: "5",
			margin: "3560",
			liquidationPrice: "73000",
		});

		const dbEvents = await purgeDemoUserState(demoId, "100-0");

		// Demo resting order removed from book & index; MM bid partially filled by 0.2 reverse close
		expect(book.bids.has("88000")).toBe(false);
		expect(book.bids.get("89900")?.totalQty).toBe("0.8");
		expect(getUserOpenOrdersSnapshot(demoId)).toEqual([]);

		// Demo RAM balance and position are completely removed; MM balance remains intact
		expect(getBalance(demoId)).toBeUndefined();
		expect(getPosition(`${demoId}:${marketId}`)).toBeUndefined();
		expect(getBalance(mmId)).toBeDefined();

		// No dirty balance left for purged demo user
		const remainingDirty = takeDirtyBalances().map(([id]) => id);
		expect(remainingDirty).not.toContain(demoId);

		// DB events contain cancellation, trade execution, and final DEMO_USER_PURGED marker
		expect(dbEvents.some((ev) => ev.eventType === "ORDER_CANCELLED")).toBe(
			true,
		);
		expect(dbEvents.some((ev) => ev.eventType === "TRADE_EXECUTED")).toBe(true);
		expect(dbEvents.at(-1)).toEqual({
			eventType: "DEMO_USER_PURGED",
			payload: { userId: demoId },
		});
	});
});
