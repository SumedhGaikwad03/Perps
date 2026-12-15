import { describe, expect, test } from "bun:test";
import { Decimal } from "common";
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
  getBalance,
  prorateRestoredOrderMargin,
  setBalance,
  unlockRestingOrderMargin,
} from "../src/state/balances";
import { getUserOpenOrder, MirrorOpenOrder } from "../src/state/openOrders";
import {
  canonicalizePrice,
  deleteBookPriceLevel,
  getOrCreateBookPriceLevel,
  getSortedBookPrices,
  isBaseTokenSupported,
} from "../src/state/orderbooks";
import { restoreSideLevels } from "../src/state/snapShot";
import type { DbEventEntry, OrderBook, Position } from "../src/types";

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
      dQty: new Decimal("3"),
      dPrice: new Decimal("10"),
      dLeverage: new Decimal("3"),
      dExpectedLockedMargin: new Decimal("10"),
      loopbackId: "lb-1",
      dbEvents,
      snapshotUsers: new Set([takerId]),
    };

    const { fills, dRemainingQty } = matchAgainstBook(
      ctx,
      getSortedBookPrices(book, "ASK"),
      true,
    );
    expect(dRemainingQty.toString()).toBe("0");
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
      dQty: new Decimal("5"),
      dPrice: new Decimal("20"),
      dLeverage: new Decimal("3"),
      dExpectedLockedMargin: new Decimal(0),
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
