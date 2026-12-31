import { describe, expect, test } from "bun:test";
import { Decimal } from "common";
import { ENGINE_GROUP, INSURANCE_FUND_USER_ID, STREAM_KEY } from "../src/config";
import { matchAgainstBook } from "../src/matching-engine/book-matcher";
import type { MatchingRunContext } from "../src/matching-engine/types";
import {
  calculateRequiredMargin,
  computeTakerReconcileDeltas,
  estimateMarketOrderMargin,
  validateOrderParams,
  validateReduceOnlyOrder,
} from "../src/orders/order-validation";
import { calculateRealizedPnl, calculateUnrealizedPnl } from "../src/positions/pnl";
import { clearPremiumSamples, exportPremiumSamples } from "../src/risk/funding";
import {
  calculateFundingPayment,
  clampFundingRate,
  computeFundingPayoutScale,
  computePayerFundingSplit,
  computeSpotPremium,
  createPremiumBucket,
  finalizeBankruptOrderRecovery,
  FUNDING_RATE_CLAMP,
  isFundingPayer,
  pushPremiumSample,
} from "../src/risk/fundingMath";
import { calculateEquity, calculateMaintenanceMargin } from "../src/risk/margin";
import {
  adjustBalance,
  clearBalances,
  getBalance,
  prorateRestoredOrderMargin,
  setBalance,
  unlockRestingOrderMargin,
} from "../src/state/balances";
import {
  clearOpenOrders,
  getUserOpenOrder,
  MirrorOpenOrder,
} from "../src/state/openOrders";
import {
  canonicalizePrice,
  clearOrderBooks,
  deleteBookPriceLevel,
  getOrCreateBookPriceLevel,
  getOrderBook,
  getSortedBookPrices,
  isBaseTokenSupported,
  setOrderBook,
} from "../src/state/orderbooks";
import {
  clearPositions,
  getPosition,
  getPositionKey,
  setPosition,
} from "../src/state/positions";
import {
  clearMarkPrices,
  clearPredictedFundingRates,
  getMarkPrice,
  getPredictedFundingRate,
  setMarkPrice,
  setPredictedFundingRate,
} from "../src/state/prices";
import {
  loadEngineSnapshot,
  restoreSideLevels,
  takeEngineSnapShot,
} from "../src/state/snapShot";
import {
  compareStreamIds,
  executeEngineCommand,
  lastProcessedEntryId,
  replayStreamCatchUp,
  resetConsumerState,
  startEngineConsumer,
  stopEngineConsumer,
} from "../src/streams/consumer";
import type {
  DbEventEntry,
  EngineSnapshotClient,
  EngineStreamClient,
  EngineStreamEntryRecord,
  OrderBook,
  Position,
} from "../src/types";
import { isEngineReplayMode } from "../src/utils/engineMode";

function makeTestBook(overrides: Partial<OrderBook> = {}): OrderBook {
  return {
    bids: new Map(),
    asks: new Map(),
    lastTradedPrice: "0",
    marketId: "mkt-btc-1",
    baseToken: "BTC",
    symbol: "BTC-PERP",
    stepSize: "0.01",
    tickSize: "0.01",
    ...overrides,
  };
}

describe("orderbooks: Decimal sorting, canonical keys, and baseToken", () => {
  test("canonicalizes trailing zeros and merges equivalent price levels", () => {
    expect(canonicalizePrice("100.0")).toBe("100");
    expect(canonicalizePrice("100.50")).toBe("100.5");
    expect(canonicalizePrice("bad")).toBeNull();

    const book = makeTestBook();
    const lvlA = getOrCreateBookPriceLevel(book, "BID", "100.0");
    const lvlB = getOrCreateBookPriceLevel(book, "BID", "100");
    expect(lvlA).toBe(lvlB);
    expect(book.bids.size).toBe(1);
    expect(getSortedBookPrices(book, "BID")).toEqual(["100"]);
  });

  test("sorts bids descending and asks ascending numerically, and cleans deleted levels", () => {
    const book = makeTestBook();
    getOrCreateBookPriceLevel(book, "BID", "99.5");
    getOrCreateBookPriceLevel(book, "BID", "105");
    getOrCreateBookPriceLevel(book, "BID", "100.25");
    getOrCreateBookPriceLevel(book, "BID", "100.0");
    expect(getSortedBookPrices(book, "BID")).toEqual([
      "105",
      "100.25",
      "100",
      "99.5",
    ]);

    deleteBookPriceLevel(book, "BID", "100.0");
    expect(getSortedBookPrices(book, "BID")).toEqual(["105", "100.25", "99.5"]);

    getOrCreateBookPriceLevel(book, "ASK", "105");
    getOrCreateBookPriceLevel(book, "ASK", "9.5");
    getOrCreateBookPriceLevel(book, "ASK", "100.00");
    expect(getSortedBookPrices(book, "ASK")).toEqual(["9.5", "100", "105"]);
  });

  test("validates supported base tokens case-insensitively", () => {
    expect(isBaseTokenSupported("btc")).toBe(true);
    expect(isBaseTokenSupported("ETH")).toBe(true);
    expect(isBaseTokenSupported("sol")).toBe(true);
    expect(isBaseTokenSupported("DOGE")).toBe(false);
  });

  test("restoreSideLevels merges duplicate un-canonicalized snapshot price keys without overwriting", () => {
    const merged = restoreSideLevels([
      [
        "100",
        {
          totalQty: "2.5",
          orders: [
            {
              userId: "u1",
              originalOrderId: "o1",
              qty: "2.5",
              filledQty: "0",
              leverage: "5",
              lockedMargin: "50",
              reduceOnly: false,
            },
          ],
        },
      ],
      [
        "100.0",
        {
          totalQty: "1.25",
          orders: [
            {
              userId: "u2",
              originalOrderId: "o2",
              qty: "1.25",
              filledQty: "0",
              leverage: "5",
              lockedMargin: "25",
              reduceOnly: false,
            },
          ],
        },
      ],
    ]);

    expect(merged.size).toBe(1);
    const level = merged.get("100");
    expect(level).toBeDefined();
    expect(level?.totalQty).toBe("3.75");
    expect(level?.orders.map((o) => o.originalOrderId)).toEqual(["o1", "o2"]);
  });
});

describe("matching & balances: repeating decimals, STP, MirrorOpenOrder leverage, hydration prorate", () => {
  test("100/3 partial fill + unlockRestingOrderMargin leaves zero locked dust and preserves MirrorOpenOrder.leverage", () => {
    const book = makeTestBook({ marketId: "mkt-repeat", lastTradedPrice: "10" });
    const makerId = "maker-repeat";
    const takerId = "taker-repeat";

    const dFullMargin = calculateRequiredMargin(
      false,
      new Decimal("10"),
      new Decimal("10"),
      new Decimal("3"),
    ); // 33.3333...
    setBalance(makerId, { available_bal: "100", locked_bal: "0" });
    adjustBalance(makerId, {
      availDelta: dFullMargin.neg(),
      lockedDelta: dFullMargin,
    });

    const askLvl = getOrCreateBookPriceLevel(book, "ASK", "10.0");
    askLvl.totalQty = "10";
    askLvl.orders.push({
      userId: makerId,
      originalOrderId: "ord-maker-1",
      qty: "10",
      filledQty: "0",
      leverage: "3",
      lockedMargin: dFullMargin.toString(),
      reduceOnly: false,
    });

    const dbEvents: DbEventEntry[] = [];
    const ctx: MatchingRunContext = {
      command: {
        messageType: "CREATE_ORDER",
        userId: takerId,
        orderId: "ord-taker-1",
        marketId: "mkt-repeat",
        side: "BID",
        orderType: "LIMIT",
        timeInForce: "IOC",
        qty: "3",
        price: "10",
        leverage: "3",
        reduceOnly: false,
      },
      book,
      isBid: true,
      opposingSide: "ASK",
      orderQty: new Decimal("3"),
      orderPrice: new Decimal("10"),
      leverage: new Decimal("3"),
      expectedLockedMargin: new Decimal("10"),
      loopbackId: "lb-1",
      dbEvents,
      snapshotUsers: new Set([takerId]),
    };

    const { fills, remainingQty } = matchAgainstBook(
      ctx,
      getSortedBookPrices(book, "ASK"),
      true,
    );
    expect(remainingQty.toString()).toBe("0");
    expect(fills).toHaveLength(1);

    const fill = fills[0];
    if (!fill) throw new Error("Expected fill");
    expect(fill.takerSide).toBe("BID");
    // Simulate maker margin release upon fill (done inside settleMatchedFills).
    adjustBalance(
      makerId,
      { lockedDelta: new Decimal(fill.makerMarginToRealase).neg() },
      dbEvents,
    );

    const mirrored = getUserOpenOrder(makerId, "ord-maker-1");
    expect(mirrored).toBeDefined();
    expect(mirrored?.status).toBe("PARTIALLY_FILLED");
    expect(mirrored?.leverage).toBe("3");
    expect(mirrored?.price).toBe("10");

    // Cancel remaining resting portion: exact locked_bal must drop to "0" without dust.
    const restingOrder = askLvl.orders[0];
    if (!restingOrder) throw new Error("Expected restingOrder");
    unlockRestingOrderMargin(restingOrder, makerId, dbEvents);
    expect(getBalance(makerId)?.locked_bal).toBe("0");
    expect(getBalance(makerId)?.available_bal).toBe(
      new Decimal(100).minus(fill.makerMarginToRealase).toString(),
    );
  });

  test("Self-Trade Prevention cancels maker and unlocks exact lockedMargin leaving zero dust", () => {
    const book = makeTestBook({ marketId: "mkt-stp" });
    const traderId = "trader-stp";
    const dMargin = calculateRequiredMargin(
      false,
      new Decimal("5"),
      new Decimal("20"),
      new Decimal("3"),
    );
    setBalance(traderId, { available_bal: "0", locked_bal: dMargin.toString() });

    const bidLvl = getOrCreateBookPriceLevel(book, "BID", "20.0");
    bidLvl.totalQty = "5";
    bidLvl.orders.push({
      userId: traderId,
      originalOrderId: "ord-self-bid",
      qty: "5",
      filledQty: "0",
      leverage: "3",
      lockedMargin: dMargin.toString(),
      reduceOnly: false,
    });
    MirrorOpenOrder({
      orderId: "ord-self-bid",
      userId: traderId,
      marketId: "mkt-stp",
      orderType: "LIMIT",
      orderSide: "BID",
      price: "20",
      qty: "5",
      filledQty: "0",
      leverage: "3",
      status: "OPEN",
      lockedMargin: dMargin.toString(),
      reduceOnly: false,
    });

    const dbEvents: DbEventEntry[] = [];
    const ctx: MatchingRunContext = {
      command: {
        messageType: "CREATE_ORDER",
        userId: traderId,
        orderId: "ord-self-ask",
        marketId: "mkt-stp",
        side: "ASK",
        orderType: "LIMIT",
        timeInForce: "IOC",
        qty: "5",
        price: "20",
        leverage: "3",
        reduceOnly: false,
      },
      book,
      isBid: false,
      opposingSide: "BID",
      orderQty: new Decimal("5"),
      orderPrice: new Decimal("20"),
      leverage: new Decimal("3"),
      expectedLockedMargin: new Decimal(0),
      loopbackId: "lb-stp",
      dbEvents,
      snapshotUsers: new Set([traderId]),
    };

    const { fills } = matchAgainstBook(ctx, getSortedBookPrices(book, "BID"), true);
    expect(fills).toHaveLength(0);
    expect(getBalance(traderId)?.locked_bal).toBe("0");
    expect(getBalance(traderId)?.available_bal).toBe(dMargin.toString());
    expect(getUserOpenOrder(traderId, "ord-self-bid")).toBeUndefined();
    expect(dbEvents.some((e) => e.eventType === "ORDER_CANCELLED")).toBe(true);
  });

  test("prorateRestoredOrderMargin prorates partially filled GTC orders and zeros reduceOnly", () => {
    const fullMargin = calculateRequiredMargin(
      false,
      new Decimal("10"),
      new Decimal("10"),
      new Decimal("3"),
    );
    const restored = prorateRestoredOrderMargin(fullMargin, "10", "7", false);
    expect(new Decimal(restored).toFixed(10)).toBe(
      new Decimal("70").div(3).toFixed(10),
    );
    expect(prorateRestoredOrderMargin(fullMargin, "10", "7", true)).toBe("0");
  });
});

describe("order-validation: params, MARKET multi-level sweeps on $0 lastTradedPrice, reduceOnly", () => {
  test("rejects non-positive explicit price on MARKET orders while allowing omitted price", () => {
    const book = makeTestBook({ lastTradedPrice: "0" });

    const validMarket = validateOrderParams(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o1",
        marketId: book.marketId,
        side: "BID",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "1",
        leverage: "2",
        reduceOnly: false,
      },
      book,
      new Decimal("1"),
      null,
      new Decimal("2"),
    );
    expect(validMarket.isValid).toBe(true);

    const zeroPriceMarket = validateOrderParams(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o2",
        marketId: book.marketId,
        side: "BID",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "1",
        price: "0",
        leverage: "2",
        reduceOnly: false,
      },
      book,
      new Decimal("1"),
      new Decimal("0"),
      new Decimal("2"),
    );
    expect(zeroPriceMarket.isValid).toBe(false);

    const maxLevAllowed = validateOrderParams(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o3",
        marketId: book.marketId,
        side: "BID",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "1",
        leverage: "20",
        reduceOnly: false,
      },
      book,
      new Decimal("1"),
      null,
      new Decimal("20"),
    );
    expect(maxLevAllowed.isValid).toBe(true);

    const overMaxLev = validateOrderParams(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o4",
        marketId: book.marketId,
        side: "BID",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "1",
        leverage: "21",
        reduceOnly: false,
      },
      book,
      new Decimal("1"),
      null,
      new Decimal("21"),
    );
    expect(overMaxLev).toEqual({
      isValid: false,
      error: "INVAILD_LEVERAGE_BRO",
      data: " ",
    });
  });

  test("estimates MARKET order sweep margin on $0 lastTradedPrice while skipping self-orders", () => {
    const book = makeTestBook({ lastTradedPrice: "0" });

    // Empty book locks 0 so order cancels cleanly.
    expect(
      estimateMarketOrderMargin(book, "taker", "BID", new Decimal(3), new Decimal(2)).toString(),
    ).toBe("0");

    // Add self-order at 90 (must be skipped by estimate due to STP), plus real asks at 100 (qty 2) and 110 (qty 3).
    const selfLvl = getOrCreateBookPriceLevel(book, "ASK", "90");
    selfLvl.totalQty = "5";
    selfLvl.orders.push({
      userId: "taker",
      originalOrderId: "o-self",
      qty: "5",
      filledQty: "0",
      leverage: "2",
      lockedMargin: "225",
      reduceOnly: false,
    });

    const lvl1 = getOrCreateBookPriceLevel(book, "ASK", "100");
    lvl1.totalQty = "2";
    lvl1.orders.push({
      userId: "maker-1",
      originalOrderId: "o-m1",
      qty: "2",
      filledQty: "0",
      leverage: "2",
      lockedMargin: "100",
      reduceOnly: false,
    });

    const lvl2 = getOrCreateBookPriceLevel(book, "ASK", "110");
    lvl2.totalQty = "3";
    lvl2.orders.push({
      userId: "maker-2",
      originalOrderId: "o-m2",
      qty: "3",
      filledQty: "0",
      leverage: "2",
      lockedMargin: "165",
      reduceOnly: false,
    });

    // Sweep qty 4 @ 2x lev => (2*100 + 2*110) / 2 = 210
    const dEst = estimateMarketOrderMargin(
      book,
      "taker",
      "BID",
      new Decimal("4"),
      new Decimal("2"),
    );
    expect(dEst.toString()).toBe("210");

    // Reconcile deltas: refund unused when actual spend <= locked; debit avail when excess spend > locked
    const refund = computeTakerReconcileDeltas(
      new Decimal("100"),
      new Decimal("85"),
      true,
    );
    expect(refund.availDelta.toString()).toBe("15");
    expect(refund.lockedDelta.toString()).toBe("-100");

    const excess = computeTakerReconcileDeltas(
      new Decimal("100"),
      new Decimal("120"),
      true,
    );
    expect(excess.availDelta.toString()).toBe("-20");
    expect(excess.lockedDelta.toString()).toBe("-100");
  });

  test("validates reduceOnly rules against open positions", () => {
    const pos: Position = {
      userId: "u1",
      marketId: "m1",
      side: "LONG",
      qty: "2",
      baseToken: "BTC",
      entryPrice: "100",
      margin: "20",
      leverage: "10",
    };

    const ok = validateReduceOnlyOrder(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o1",
        marketId: "m1",
        side: "ASK",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "2",
        leverage: "10",
        reduceOnly: true,
      },
      pos,
      new Decimal("2"),
      new Decimal("2"),
      "ASK",
    );
    expect(ok.isValid).toBe(true);

    const wrongSide = validateReduceOnlyOrder(
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o2",
        marketId: "m1",
        side: "BID",
        orderType: "MARKET",
        timeInForce: "IOC",
        qty: "1",
        leverage: "10",
        reduceOnly: true,
      },
      pos,
      new Decimal("2"),
      new Decimal("1"),
      "BID",
    );
    expect(wrongSide.isValid).toBe(false);
  });
});

describe("risk/margin & positions/pnl math", () => {
  test("computes maintenance margin, equity, and realized/unrealized PnL accurately", () => {
    expect(calculateMaintenanceMargin("2", "50000", "0.025").toString()).toBe(
      "2500",
    );
    expect(calculateEquity("1000", "-250").toString()).toBe("750");
    expect(calculateRealizedPnl("LONG", "100", "115", "2").toString()).toBe(
      "30",
    );
    expect(calculateRealizedPnl("SHORT", "100", "90", "3").toString()).toBe(
      "30",
    );
    expect(calculateUnrealizedPnl("SHORT", "100", "105", "4").toString()).toBe(
      "-20",
    );
  });
});

describe("risk/fundingMath: TWAP clamping, payer split, bankruptcy recovery, and zero-sum scale", () => {
  test("TWAP sliding window drops oldest sample and clamps to +-FUNDING_RATE_CLAMP", () => {
    const bucket = createPremiumBucket();
    const rate1 = pushPremiumSample(bucket, new Decimal("0.001"), 2);
    expect(rate1.toString()).toBe(FUNDING_RATE_CLAMP.toString());

    const rate2 = pushPremiumSample(bucket, new Decimal("-0.002"), 2);
    // avg = (0.001 + -0.002) / 2 = -0.0005 -> exact lower clamp
    expect(rate2.toString()).toBe(FUNDING_RATE_CLAMP.neg().toString());

    // Push 3rd sample drops +0.001 => avg = (-0.002 + 0.002) / 2 = 0
    const rate3 = pushPremiumSample(bucket, new Decimal("0.002"), 2);
    expect(rate3.toString()).toBe("0");

    expect(computeSpotPremium("105", "100")?.toString()).toBe("0.05");
    expect(computeSpotPremium("0", "100")).toBeNull();
    expect(clampFundingRate(new Decimal("0.5")).toString()).toBe("0.0005");
  });

  test("handles payer balance/margin split, bankruptcy recovery, and zero-sum pro-rata payout scaling", () => {
    expect(isFundingPayer("LONG", new Decimal("0.0002"))).toBe(true);
    expect(isFundingPayer("SHORT", new Decimal("0.0002"))).toBe(false);
    expect(isFundingPayer("SHORT", new Decimal("-0.0002"))).toBe(true);

    const payment = calculateFundingPayment(
      "10",
      new Decimal("100"),
      new Decimal("0.0005"),
    );
    expect(payment.toString()).toBe("0.5");

    // Shortfall exceeds avail + margin => bankrupt with unpaidAfterMargin = 0.2
    const split = computePayerFundingSplit(
      new Decimal("0.1"),
      new Decimal("0.2"),
      payment,
    );
    expect(split.isBankrupt).toBe(true);
    expect(split.unpaidAfterMargin.toString()).toBe("0.2");

    // Reclaiming 0.15 from resting orders leaves 0.05 bad debt; total collected = 0.45
    const rec = finalizeBankruptOrderRecovery(
      payment,
      split.unpaidAfterMargin,
      new Decimal("0.15"),
    );
    expect(rec.badDebt.toString()).toBe("0.05");
    expect(rec.collected.toString()).toBe("0.45");
    expect(rec.nextAvail.toString()).toBe("0");

    // If owed = 0.5 and collected + reserve = 0.45, scale = 0.9 so total payouts <= 0.45
    const scale = computeFundingPayoutScale(new Decimal("0.5"), rec.collected);
    expect(scale.toString()).toBe("0.9");
  });
});

function resetEngineMemory(): void {
  stopEngineConsumer();
  resetConsumerState();
  clearBalances();
  clearPositions();
  clearOpenOrders();
  clearOrderBooks();
  clearMarkPrices();
  clearPredictedFundingRates();
  clearPremiumSamples();
}

function makeMockRedisHarness(entries: EngineStreamEntryRecord[]) {
  const kv = new Map<string, string>();
  const ackedIds: string[] = [];
  let replayModeObservedDuringCommand: boolean | null = null;
  let lastDeliveredId = "0-0";
  let pendingFirstId: string | null = null;
  const pelQueue: EngineStreamEntryRecord[] = [];

  const snapshotClient: EngineSnapshotClient = {
    get: async (key) => kv.get(key) ?? null,
    set: async (key, value) => {
      kv.set(key, value);
    },
    xTrim: async () => 0,
  };

  const streamClient: EngineStreamClient = {
    xAck: async (_key, _group, id) => {
      ackedIds.push(id);
      if (id === pendingFirstId) {
        stopEngineConsumer();
      }
      return 1;
    },
    xGroupCreate: async () => "OK",
    xInfoGroups: async () => [
      {
        name: ENGINE_GROUP,
        "last-delivered-id": lastDeliveredId,
      },
    ],
    xPending: async () => ({
      pending: pendingFirstId ? pelQueue.length : 0,
      firstId: pendingFirstId,
      lastId: pendingFirstId,
    }),
    xRange: async (_key, start, _end) => {
      const exclusiveStart = start.startsWith("(") ? start.slice(1) : "";
      return entries.filter((entry) =>
        exclusiveStart ? compareStreamIds(entry.id, exclusiveStart) > 0 : true,
      );
    },
    xReadGroup: async (_group, _consumer, streams) => {
      const streamReq = streams[0];
      if (!streamReq) return null;
      if (streamReq.id === "0") {
        if (pelQueue.length === 0) return [];
        const batch = pelQueue.splice(0, pelQueue.length);
        return [{ name: STREAM_KEY, messages: batch }];
      }
      stopEngineConsumer();
      return null;
    },
  };

  return {
    kv,
    ackedIds,
    setGroupCursor(deliveredId: string, pendingEntry?: EngineStreamEntryRecord) {
      lastDeliveredId = deliveredId;
      pelQueue.length = 0;
      if (pendingEntry) {
        pendingFirstId = pendingEntry.id;
        pelQueue.push(pendingEntry);
      } else {
        pendingFirstId = null;
      }
    },
    recordReplayFlagSnapshot() {
      replayModeObservedDuringCommand = isEngineReplayMode();
    },
    getReplayFlagSnapshot() {
      return replayModeObservedDuringCommand;
    },
    snapshotClient,
    streamClient,
  };
}

describe("deterministic stream & crash-safe replay", () => {
  test("compareStreamIds compares <ms>-<seq> numerically rather than lexicographically", () => {
    expect(compareStreamIds("99-0", "100-0")).toBe(-1);
    expect(compareStreamIds("100-2", "100-10")).toBe(-1);
    expect(compareStreamIds("100-10", "100-2")).toBe(1);
    expect(compareStreamIds("100-5", "100-5")).toBe(0);
  });

  test("MARK_PRICE_UPDATE triggers deterministic liquidation with liq:<entryId>:<posKey>", async () => {
    resetEngineMemory();
    try {
      const book = makeTestBook({
        marketId: "mkt-btc",
        lastTradedPrice: "100",
      });
      // Liquidator counterparty resting BID @ 85 absorbs Alice's bankruptcy close cleanly
      const liqLevel = getOrCreateBookPriceLevel(book, "BID", "85");
      liqLevel.orders.push({
        userId: "bob-liq",
        originalOrderId: "ord-liq-maker",
        qty: "1",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "17",
        reduceOnly: false,
      });
      liqLevel.totalQty = "1";

      // Alice resting BID @ 95 must be purged before close so she never self-trades
      const aliceRestLevel = getOrCreateBookPriceLevel(book, "BID", "95");
      aliceRestLevel.orders.push({
        userId: "alice",
        originalOrderId: "ord-alice-rest",
        qty: "1",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "10",
        reduceOnly: false,
      });
      aliceRestLevel.totalQty = "1";
      setOrderBook("mkt-btc", book);

      MirrorOpenOrder({
        orderId: "ord-alice-rest",
        userId: "alice",
        marketId: "mkt-btc",
        orderType: "LIMIT",
        orderSide: "BID",
        price: "95",
        qty: "1",
        leverage: "5",
        lockedMargin: "10",
        reduceOnly: false,
      });
      setBalance("alice", { available_bal: "80", locked_bal: "10" });
      setBalance("bob-liq", { available_bal: "500", locked_bal: "17" });
      setBalance(INSURANCE_FUND_USER_ID, { available_bal: "0", locked_bal: "0" });
      setPosition(getPositionKey("alice", "mkt-btc"), {
        userId: "alice",
        marketId: "mkt-btc",
        baseToken: "BTC",
        side: "LONG",
        qty: "1",
        entryPrice: "100",
        margin: "20",
        leverage: "5",
        liquidationPrice: "82.05",
      });

      const harness = makeMockRedisHarness([]);
      await executeEngineCommand(
        {
          messageType: "MARK_PRICE_UPDATE",
          baseToken: "BTC",
          markPrice: "82.00",
          timestamp: 1000,
        },
        "",
        "101-0",
        harness.streamClient,
      );

      expect(getMarkPrice("BTC")).toBe("82.00");
      expect(getPosition(getPositionKey("alice", "mkt-btc"))).toBeUndefined();
      expect(getUserOpenOrder("alice", "ord-alice-rest")).toBeUndefined();
      expect(getBalance("alice")?.locked_bal).toBe("0");
      expect(getBalance("alice")?.available_bal).toBe("90");
      // Surplus above Alice's $80 bankruptcy price ($5) + bob-liq maker fee ($85 * 0.0002 = $0.017)
      expect(getBalance(INSURANCE_FUND_USER_ID)?.available_bal).toBe("5.017");
      expect(harness.ackedIds).toEqual(["101-0"]);
    } finally {
      resetEngineMemory();
    }
  });

  test("replays MARK_PRICE_UPDATE liquidation in exact order before subsequent orders, keeps taker fees, and hands PEL tail to consumer", async () => {
    resetEngineMemory();
    try {
      const book = makeTestBook({
        marketId: "mkt-btc",
        lastTradedPrice: "100",
      });
      // Alice holds LONG 1 @ 100 plus a resting BID @ 95
      const aliceLevel = getOrCreateBookPriceLevel(book, "BID", "95");
      aliceLevel.orders.push({
        userId: "alice",
        originalOrderId: "ord-alice",
        qty: "1",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "10",
        reduceOnly: false,
      });
      aliceLevel.totalQty = "1";

      // Bob2 rests BID @ 85 so Alice's reverse liquidation close fills above bankruptcy ($80)
      const absorbLevel = getOrCreateBookPriceLevel(book, "BID", "85");
      absorbLevel.orders.push({
        userId: "bob-absorb",
        originalOrderId: "ord-absorb",
        qty: "1",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "17",
        reduceOnly: false,
      });
      absorbLevel.totalQty = "1";

      // Charlie rests ASK @ 96 for T2 Bob order
      const charlieLevel = getOrCreateBookPriceLevel(book, "ASK", "96");
      charlieLevel.orders.push({
        userId: "charlie",
        originalOrderId: "ord-charlie",
        qty: "1",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "19.2",
        reduceOnly: false,
      });
      charlieLevel.totalQty = "1";

      setOrderBook("mkt-btc", book);
      setMarkPrice("BTC", "100");
      setPredictedFundingRate("mkt-btc", "0.000100");
      setBalance("alice", { available_bal: "100", locked_bal: "10" });
      setBalance("bob", { available_bal: "100", locked_bal: "0" });
      setBalance("bob-absorb", { available_bal: "500", locked_bal: "17" });
      setBalance("charlie", { available_bal: "200", locked_bal: "19.2" });
      setBalance("dave", { available_bal: "200", locked_bal: "0" });
      setBalance(INSURANCE_FUND_USER_ID, { available_bal: "0", locked_bal: "0" });
      setPosition(getPositionKey("alice", "mkt-btc"), {
        userId: "alice",
        marketId: "mkt-btc",
        baseToken: "BTC",
        side: "LONG",
        qty: "1",
        entryPrice: "100",
        margin: "20",
        leverage: "5",
        liquidationPrice: "82.05",
      });

      const pelEntry: EngineStreamEntryRecord = {
        id: "104-0",
        message: {
          loopbackId: "",
          payload: JSON.stringify({
            messageType: "ON_RAMP",
            userId: "eve",
            amount: "50",
          }),
        },
      };

      const entries: EngineStreamEntryRecord[] = [
        {
          id: "101-0",
          message: {
            loopbackId: "backend-1:req-1",
            payload: JSON.stringify({
              messageType: "CREATE_ORDER",
              userId: "bob",
              orderId: "ord-bob",
              marketId: "mkt-btc",
              qty: "1",
              price: "96",
              orderType: "LIMIT",
              leverage: "5",
              timeInForce: "GTC",
              side: "BID",
              reduceOnly: false,
            }),
          },
        },
        {
          id: "102-0",
          message: {
            loopbackId: "",
            payload: JSON.stringify({
              messageType: "MARK_PRICE_UPDATE",
              baseToken: "BTC",
              markPrice: "82.00",
              timestamp: 2000,
            }),
          },
        },
        {
          id: "103-0",
          message: {
            loopbackId: "backend-1:req-2",
            payload: JSON.stringify({
              messageType: "CREATE_ORDER",
              userId: "dave",
              orderId: "ord-dave",
              marketId: "mkt-btc",
              qty: "1",
              price: "95",
              orderType: "LIMIT",
              leverage: "5",
              timeInForce: "GTC",
              side: "ASK",
              reduceOnly: false,
            }),
          },
        },
        pelEntry,
      ];

      const harness = makeMockRedisHarness(entries);
      // T1: Save snapshot at "100-0"
      await takeEngineSnapShot(harness.snapshotClient, "100-0");

      // Simulate total RAM loss on process crash
      resetEngineMemory();

      // T5 reboot: load snapshot ("100-0") + mark tail "104-0" as crashed in PEL
      harness.setGroupCursor("104-0", pelEntry);
      const restoredId = await loadEngineSnapshot(harness.snapshotClient);
      expect(restoredId).toBe("100-0");
      expect(getMarkPrice("BTC")).toBe("100");
      expect(getPredictedFundingRate("mkt-btc")).toBe("0.000100");

      await replayStreamCatchUp(harness.streamClient, restoredId ?? "");

      // Replay mode must cleanly exit back to false and must NOT emit xAck during committed prefix
      expect(isEngineReplayMode()).toBe(false);
      expect(harness.ackedIds).toEqual([]);
      expect(lastProcessedEntryId).toBe("103-0");

      // Historical mark price tick restored
      expect(getMarkPrice("BTC")).toBe("82.00");
      // T3 liquidation occurred BEFORE T4 Dave ASK@95 -> Alice gone, Dave rests on book instead of matching Alice
      expect(getPosition(getPositionKey("alice", "mkt-btc"))).toBeUndefined();
      expect(getUserOpenOrder("alice", "ord-alice")).toBeUndefined();
      const restoredBook = getOrderBook("mkt-btc");
      expect(restoredBook?.asks.get("95")?.orders[0]?.originalOrderId).toBe(
        "ord-dave",
      );
      expect(getUserOpenOrder("dave", "ord-dave")?.status).toBe("OPEN");

      // T2 Bob paid initial lock (19.2) + taker fee (0.0192) -> 80.7808 even during replay (no loopbackId === "" bypass)
      expect(getBalance("bob")?.available_bal).toBe("80.7808");
      // Insurance received Bob taker (0.0192) + Charlie maker (0.0192) + Alice surplus (5) + bob-absorb maker (0.017)
      expect(getBalance(INSURANCE_FUND_USER_ID)?.available_bal).toBe("5.0554");

      // PEL entry "104-0" was not run during committed catch-up; consumer draining "0" executes and acks it
      expect(getBalance("eve")).toBeUndefined();
      await startEngineConsumer(harness.streamClient);
      expect(getBalance("eve")?.available_bal).toBe("50");
      expect(harness.ackedIds).toEqual(["104-0"]);
    } finally {
      resetEngineMemory();
    }
  });

  test("persists TWAP premiumSamples across snapshot and runs liquidation sweep after SETTLE_FUNDING margin debit", async () => {
    resetEngineMemory();
    try {
      const book = makeTestBook({
        marketId: "mkt-btc",
        lastTradedPrice: "105",
      });
      // Liquidator BID @ 98 absorbs payer close once funding deduction leaves payer below MRR
      const liqLevel = getOrCreateBookPriceLevel(book, "BID", "98");
      liqLevel.orders.push({
        userId: "liq-mm",
        originalOrderId: "ord-liq-mm",
        qty: "10",
        filledQty: "0",
        leverage: "5",
        lockedMargin: "196",
        reduceOnly: false,
      });
      liqLevel.totalQty = "10";
      setOrderBook("mkt-btc", book);
      setMarkPrice("BTC", "100");

      const harness = makeMockRedisHarness([]);
      // Enqueue TWAP sample through stream dispatcher
      await executeEngineCommand(
        { messageType: "FUNDING_SAMPLE", timestamp: 1000 },
        "",
        "201-0",
        harness.streamClient,
      );
      expect(getPredictedFundingRate("mkt-btc")).toBe("0.000500");

      // Round-trip snapshot to verify premiumSamples & predictedFundingRates survive reboot
      await takeEngineSnapShot(harness.snapshotClient, "201-0");
      resetEngineMemory();
      await loadEngineSnapshot(harness.snapshotClient);

      expect(getPredictedFundingRate("mkt-btc")).toBe("0.000500");
      expect(exportPremiumSamples()).toEqual([["mkt-btc", ["0.05"]]]);

      // Set up payer right above 2.5% MRR ($25 on 10 BTC @ $100) so 0.0005 * $1000 = $0.50 funding fee triggers liquidation
      setBalance("payer", { available_bal: "0", locked_bal: "0" });
      setBalance("receiver", { available_bal: "100", locked_bal: "0" });
      setBalance("liq-mm", { available_bal: "1000", locked_bal: "196" });
      setBalance(INSURANCE_FUND_USER_ID, { available_bal: "0", locked_bal: "0" });
      setPosition(getPositionKey("payer", "mkt-btc"), {
        userId: "payer",
        marketId: "mkt-btc",
        baseToken: "BTC",
        side: "LONG",
        qty: "10",
        entryPrice: "100",
        margin: "25.3",
        leverage: "10",
      });
      setPosition(getPositionKey("receiver", "mkt-btc"), {
        userId: "receiver",
        marketId: "mkt-btc",
        baseToken: "BTC",
        side: "SHORT",
        qty: "10",
        entryPrice: "100",
        margin: "200",
        leverage: "5",
      });

      await executeEngineCommand(
        { messageType: "SETTLE_FUNDING", timestamp: 2000 },
        "",
        "202-0",
        harness.streamClient,
      );

      // Receiver received full $0.50 funding credit
      expect(getBalance("receiver")?.available_bal).toBe("100.5");
      // Payer margin dropped from 25.3 -> 24.8 <= $25 MRR, so post-funding liquidation sweep closed payer cleanly
      expect(getPosition(getPositionKey("payer", "mkt-btc"))).toBeUndefined();
      expect(getPredictedFundingRate("mkt-btc")).toBe("0");
      expect(harness.ackedIds).toEqual(["201-0", "202-0"]);
    } finally {
      resetEngineMemory();
    }
  });
});
