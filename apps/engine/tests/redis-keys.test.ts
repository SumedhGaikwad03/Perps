import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Decimal, REDIS_HASH_DATA_FIELD } from "common";
import { INSURANCE_FUND_USER_ID } from "../src/config";
import { publishMarkPriceToRedis } from "../src/market-data/mark-price.service";
import { finalizeOrderRemainder } from "../src/matching-engine/remainder";
import type { MatchingRunContext } from "../src/matching-engine/types";
import {
  clearBalances,
  setBalance,
  takeDirtyBalances,
} from "../src/state/balances";
import {
  clearPendingDepthTimers,
  publishDepthSnapshot,
} from "../src/state/depthPublisher";
import { clearOpenOrders } from "../src/state/openOrders";
import {
  clearOrderBooks,
  getOrCreateBookPriceLevel,
  setOrderBook,
} from "../src/state/orderbooks";
import { clearPositions } from "../src/state/positions";
import {
  clearMarkPrices,
  clearPredictedFundingRates,
  setMarkPrice,
  setPredictedFundingRate,
} from "../src/state/prices";
import { publisher } from "../src/streams/publisher";
import type { OrderBook } from "../src/types";
import { setEngineReplayMode } from "../src/utils/engineMode";

function makeTestBook(overrides: Partial<OrderBook> = {}): OrderBook {
  return {
    bids: new Map(),
    asks: new Map(),
    lastTradedPrice: "95000",
    marketId: "mkt-btc-uuid",
    baseToken: "BTC",
    symbol: "BTC_USDC",
    stepSize: "0.01",
    tickSize: "0.1",
    ...overrides,
  };
}

describe("normalized Redis hash & Pub/Sub keys", () => {
  const activeSpies: Array<{ mockRestore: () => void }> = [];
  const originalIsOpenDescriptor = Object.getOwnPropertyDescriptor(
    publisher,
    "isOpen",
  );

  function stubOpenPublisher() {
    Object.defineProperty(publisher, "isOpen", {
      configurable: true,
      get: () => true,
    });

    const hSetCalls: Array<{ key: string; field: string; value: string }> = [];
    const publishCalls: Array<{ channel: string; payload: string }> = [];

    const mockTx = {
      hSet(key: string, field: string, value: string) {
        hSetCalls.push({ key, field, value });
        return mockTx;
      },
      publish(channel: string, payload: string) {
        publishCalls.push({ channel, payload });
        return mockTx;
      },
      xAdd() {
        return mockTx;
      },
      async exec() {
        return [];
      },
    };

    activeSpies.push(
      spyOn(publisher, "hSet").mockImplementation(
        async (...args: unknown[]) => {
          const [key, field, value] = args;
          hSetCalls.push({
            key: String(key),
            field: String(field),
            value: String(value),
          });
          return 1;
        },
      ),
    );
    activeSpies.push(
      spyOn(publisher, "hDel").mockImplementation(async () => 0),
    );
    activeSpies.push(
      spyOn(publisher, "publish").mockImplementation(
        async (channel: unknown, payload: unknown) => {
          publishCalls.push({
            channel: String(channel),
            payload: String(payload),
          });
          return 1;
        },
      ),
    );
    activeSpies.push(
      spyOn(publisher, "multi").mockImplementation(
        () => mockTx as unknown as ReturnType<typeof publisher.multi>,
      ),
    );

    return { hSetCalls, publishCalls };
  }

  afterEach(async () => {
    await Promise.resolve();
    clearPendingDepthTimers();
    takeDirtyBalances();
    setEngineReplayMode(false);
    clearBalances();
    clearPositions();
    clearOpenOrders();
    clearOrderBooks();
    clearMarkPrices();
    clearPredictedFundingRates();

    while (activeSpies.length > 0) {
      activeSpies.pop()?.mockRestore();
    }

    if (originalIsOpenDescriptor) {
      Object.defineProperty(publisher, "isOpen", originalIsOpenDescriptor);
    } else {
      Reflect.deleteProperty(publisher, "isOpen");
    }
  });

  test("publishDepthSnapshot writes market:<marketId>:depth and publishes pub:depth:<symbol> only", () => {
    const { hSetCalls, publishCalls } = stubOpenPublisher();
    const book = makeTestBook();
    const bidLevel = getOrCreateBookPriceLevel(book, "BID", "94990");
    bidLevel.totalQty = "1.5";
    bidLevel.orders.push({
      userId: "u1",
      originalOrderId: "o1",
      qty: "1.5",
      filledQty: "0",
      leverage: "5",
      lockedMargin: "28497",
      reduceOnly: false,
    });
    setOrderBook(book.marketId, book);
    setMarkPrice("BTC", "95005");
    setPredictedFundingRate(book.marketId, "0.0001");

    publishDepthSnapshot(book.marketId);

    expect(hSetCalls.map((c) => [c.key, c.field])).toEqual([
      ["market:mkt-btc-uuid:depth", REDIS_HASH_DATA_FIELD],
    ]);
    expect(hSetCalls.some((c) => c.key === "market:BTC_USDC:depth")).toBe(false);

    expect(publishCalls.map((c) => c.channel)).toEqual(["pub:depth:BTC_USDC"]);
    expect(publishCalls.some((c) => c.channel === "pub:depth:mkt-btc-uuid")).toBe(
      false,
    );
  });

  test("trade execution publishes pub:trades:<symbol> only", async () => {
    const { publishCalls } = stubOpenPublisher();
    const book = makeTestBook();
    setOrderBook(book.marketId, book);
    setBalance("taker-1", { available_bal: "1000", locked_bal: "1900" });
    setBalance(INSURANCE_FUND_USER_ID, { available_bal: "0", locked_bal: "0" });

    const ctx: MatchingRunContext = {
      command: {
        messageType: "CREATE_ORDER",
        userId: "taker-1",
        orderId: "ord-taker-1",
        marketId: book.marketId,
        side: "BID",
        qty: "0.1",
        price: "95000",
        orderType: "LIMIT",
        leverage: "5",
        timeInForce: "GTC",
        reduceOnly: false,
      },
      book,
      isBid: true,
      opposingSide: "ASK",
      orderQty: new Decimal("0.1"),
      orderPrice: new Decimal("95000"),
      leverage: new Decimal("5"),
      expectedLockedMargin: new Decimal("1900"),
      loopbackId: "",
      externalDbEvents: [],
      dbEvents: [],
      snapshotUsers: new Set(),
    };

    const fills = [
      {
        price: "95000",
        qty: "0.1",
        makerUserId: "maker-1",
        makerOrderId: "ord-maker-1",
        makerUserLeverage: "5",
        makerMarginToRealase: "1900",
        takerOrderId: "ord-taker-1",
        takerSide: "BID" as const,
      },
    ];

    await finalizeOrderRemainder(ctx, fills, new Decimal(0));
    await Promise.resolve();

    const tradeChannels = publishCalls
      .filter((c) => c.channel.startsWith("pub:trades:"))
      .map((c) => c.channel);
    expect(tradeChannels).toEqual(["pub:trades:BTC_USDC"]);
    expect(
      publishCalls.some((c) => c.channel === "pub:trades:mkt-btc-uuid"),
    ).toBe(false);
  });

  test("publishMarkPriceToRedis writes market:markPrices and market:<marketId>:markPrice and publishes symbol & baseToken only", async () => {
    const { hSetCalls, publishCalls } = stubOpenPublisher();
    const book = makeTestBook();
    setOrderBook(book.marketId, book);

    publishMarkPriceToRedis("BTC", "95100", 1_700_000_000_000, true);
    await Promise.resolve();

    expect(hSetCalls).toEqual([
      { key: "market:markPrices", field: "BTC", value: "95100" },
      {
        key: "market:mkt-btc-uuid:markPrice",
        field: REDIS_HASH_DATA_FIELD,
        value: "95100",
      },
    ]);
    expect(
      hSetCalls.some((c) => c.key === "market:BTC_USDC:markPrice"),
    ).toBe(false);

    expect(publishCalls.map((c) => c.channel)).toEqual([
      "pub:markPrice:BTC",
      "pub:markPrice:BTC_USDC",
    ]);
    expect(
      publishCalls.some((c) => c.channel === "pub:markPrice:mkt-btc-uuid"),
    ).toBe(false);
  });
});
