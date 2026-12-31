import { afterEach, describe, expect, it } from "bun:test";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import type { WsClientMessage, WsServerMessage } from "common/ws";

// Provide minimal browser globals before importing stores/wsStoreSync in Bun test environment.
const mockStorage = new Map<string, string>();
if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => mockStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        mockStorage.set(key, value);
      },
      removeItem: (key: string) => {
        mockStorage.delete(key);
      },
      clear: () => {
        mockStorage.clear();
      },
    },
    configurable: true,
  });
}

if (typeof globalThis.requestAnimationFrame === "undefined") {
  let rafSeq = 0;
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    value: (cb: FrameRequestCallback) => {
      rafSeq += 1;
      cb(performance.now());
      return rafSeq;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    value: () => {},
    configurable: true,
  });
}

import { api, resolveApiBaseUrl } from "../src/services/api";
import { resolveWsUrl, WsStoreSync } from "../src/services/wsStoreSync";
import { loadStoredSession, useAuthStore } from "../src/stores/useAuthStore";
import { useMarketStore } from "../src/stores/useMarketStore";
import { useUserStore } from "../src/stores/useUserStore";
import {
  DEFAULT_CHART_TIMEFRAME,
  formatCandleResponse,
  mergeTradeIntoCandles,
  TIMEFRAME_SECONDS,
} from "../src/utils/candles";
import {
  formatFundingRatePct,
  formatPrice,
  formatQty,
  formatSignedUsd,
  formatUsd,
  getTickDecimals,
  normalizeDecimal,
  resolveDisplayPerpPrice,
  snapToStep,
  snapToTick,
} from "../src/utils/format";
import {
  calculatePositionMetrics,
  computePortfolioSummary,
  estimateLiquidationPrice,
  filterActiveOpenOrders,
  getOpenOrderLockedMargin,
  resolvePositionMarkPrice,
} from "../src/utils/marginMath";
import {
  calculatePercentageOrderQty,
  getReduceOnlyValidationState,
  matchesMarket,
} from "../src/utils/orderSizing";

describe("apps/web format utilities", () => {
  it("snaps prices and quantities with Decimal including scientific notation increments", () => {
    expect(snapToTick("89123.4", "1")).toBe("89123");
    expect(snapToTick("100.126", "0.01")).toBe("100.13");
    expect(snapToStep("0.000156", "1e-5")).toBe("0.00016");
    expect(snapToStep("0.1", "0.01")).toBe("0.10");

    expect(formatQty("0.3999999999999999")).toBe("0.4");
    expect(formatQty("1.2345", "1e-2")).toBe("1.23");
    expect(formatPrice("89000.5", "0.1")).toBe("89000.5");
    expect(normalizeDecimal("  0100.500 ")).toBe("100.5");

    expect(formatFundingRatePct("0.00025")).toBe("+0.0250%");
    expect(formatFundingRatePct("-0.0005")).toBe("-0.0500%");
    expect(formatFundingRatePct(null)).toBe("+0.0000%");
  });

  it("formats currency cleanly without $- artifacts and guards stale perp prices", () => {
    expect(formatUsd("-19.54")).toBe("-$19.54");
    expect(formatUsd("-0.0001")).toBe("$0.00");
    expect(formatUsd(197.496, 2, 2)).toBe("$197.50");
    expect(formatSignedUsd("12.345")).toBe("+$12.35");
    expect(formatSignedUsd("-0.79")).toBe("-$0.79");
    expect(formatSignedUsd("-0.001")).toBe("+$0.00");
    expect(getTickDecimals("1")).toBe(2);
    expect(getTickDecimals("0.1")).toBe(2);
    expect(getTickDecimals("0.0001")).toBe(4);

    // Rejects >25% off-mark stale prices and falls back cleanly
    expect(
      resolveDisplayPerpPrice({
        liveTradePrice: "80000",
        orderbookLastPrice: "50100",
        marketLastPrice: "50000",
        markPrice: "50000",
      }),
    ).toBe(50100);
    expect(
      resolveDisplayPerpPrice({
        liveTradePrice: "80000",
        orderbookLastPrice: "80000",
        marketLastPrice: "80000",
        markPrice: "50000",
      }),
    ).toBe(50000);
  });
});

describe("apps/web candles utilities", () => {
  it("normalizes, deduplicates, and sorts historical candle responses", () => {
    expect(DEFAULT_CHART_TIMEFRAME).toBe("15m");
    expect(TIMEFRAME_SECONDS["15m"]).toBe(900);
    const bars = formatCandleResponse([
      { time: 120, open: 100, high: 105, low: 99, close: 103, volume: 2 },
      { time: 60, open: 95, high: 101, low: 94, close: 100, volume: 1 },
      { time: 120, open: 100, high: 106, low: 98, close: 104, volume: 3 },
      { time: "bad", open: 0, high: 1, low: 1, close: 1 },
    ]);

    expect(bars).toEqual([
      { time: 60, open: 95, high: 101, low: 94, close: 100, volume: 1 },
      { time: 120, open: 100, high: 106, low: 98, close: 104, volume: 3 },
    ]);
  });

  it("merges live trades into active bucket, opens new buckets, and skips older timestamps", () => {
    const base = [
      { time: 60, open: 100, high: 102, low: 99, close: 101, volume: 2 },
    ];

    const sameBucket = mergeTradeIntoCandles(base, 105, 85_000, 60, 1.5);
    expect(sameBucket.updatedBar).toEqual({
      time: 60,
      open: 100,
      high: 105,
      low: 99,
      close: 105,
      volume: 3.5,
    });

    const nextBucket = mergeTradeIntoCandles(
      sameBucket.nextCandles,
      103,
      125_000,
      60,
      0.5,
    );
    expect(nextBucket.nextCandles).toHaveLength(2);
    expect(nextBucket.updatedBar).toEqual({
      time: 120,
      open: 105,
      high: 105,
      low: 103,
      close: 103,
      volume: 0.5,
    });

    const stale = mergeTradeIntoCandles(nextBucket.nextCandles, 90, 30_000, 60);
    expect(stale.updatedBar).toBeNull();
    expect(stale.nextCandles).toHaveLength(2);
  });
});

describe("apps/web orderSizing & market matching", () => {
  it("matches strictly by marketId and avoids cross-market BTC collisions", () => {
    const btcMain = { id: "m-btc-1", symbol: "BTC_USDC" };
    const btcMini = { id: "m-btc-2", symbol: "BTC_PERP_2" };

    expect(matchesMarket({ marketId: "m-btc-1", symbol: "BTC_USDC" }, btcMain)).toBe(true);
    expect(matchesMarket({ marketId: "m-btc-2", symbol: "BTC_PERP_2" }, btcMain)).toBe(false);
    expect(matchesMarket({ marketId: "m-btc-2", symbol: "BTC_USDC" }, btcMain)).toBe(false);
    expect(matchesMarket({ symbol: "BTC_USDC" }, btcMain)).toBe(true);
    expect(matchesMarket({ symbol: "BTC_PERP_2" }, btcMain)).toBe(false);
    expect(matchesMarket({ marketId: "m-btc-2" }, btcMini)).toBe(true);
  });

  it("floors percentage sizing with Decimal and validates reduceOnly bounds", () => {
    const qty = calculatePercentageOrderQty({
      pct: 1,
      stepSize: "1e-5",
      reduceOnly: false,
      availableBalance: "100",
      leverage: "2",
      effectivePrice: 20000,
    });
    // 100 * 1 * 2 / 20000 = 0.01 -> "0.01000"
    expect(qty).toBe("0.01000");

    const reduceQty = calculatePercentageOrderQty({
      pct: 0.5,
      stepSize: "0.01",
      reduceOnly: true,
      activeMarketPosition: {
        marketId: "m1",
        side: "LONG",
        qty: "1.23",
        entryPrice: "100",
        margin: "12.3",
        leverage: "10",
      },
      availableBalance: "0",
      leverage: "1",
      effectivePrice: 100,
    });
    expect(reduceQty).toBe("0.61");

    // Leverage > 20x is capped to MAX_LEVERAGE (20x) during percentage sizing
    const cappedQty = calculatePercentageOrderQty({
      pct: 1,
      stepSize: "0.001",
      reduceOnly: false,
      availableBalance: "100",
      leverage: "50",
      effectivePrice: 2000,
    });
    // 100 * 1 * 20 / 2000 = 1.000
    expect(cappedQty).toBe("1.000");

    const check = getReduceOnlyValidationState({
      reduceOnly: true,
      side: "BID",
      numericQty: 1,
      activeMarketPosition: {
        marketId: "m1",
        side: "LONG",
        qty: "1",
        entryPrice: "100",
        margin: "10",
        leverage: "10",
      },
      marketSymbol: "SOL_USDC",
    });
    expect(check.isReduceDirectionInvalid).toBe(true);
  });
});

describe("apps/web marginMath & portfolio summary", () => {
  it("computes liquidation price, per-market marks, order margins, and summary using Decimal", () => {
    expect(estimateLiquidationPrice("LONG", 100, 10, 0.025)).toBeCloseTo(92.5, 6);
    expect(estimateLiquidationPrice("SHORT", 100, 10, 0.025)).toBeCloseTo(107.5, 6);

    const markets = [
      {
        id: "m-btc",
        symbol: "BTC_USDC",
        slug: "btc_usdc",
        baseToken: "BTC",
        tickSize: "1",
        stepSize: "0.001",
        markPrice: "90000",
      },
      {
        id: "m-eth",
        symbol: "ETH_USDC",
        slug: "eth_usdc",
        baseToken: "ETH",
        tickSize: "0.1",
        stepSize: "0.001",
        markPrice: "3000",
      },
    ];

    const ethPos = {
      marketId: "m-eth",
      side: "LONG" as const,
      qty: "2",
      entryPrice: "2500",
      margin: "500",
      leverage: "10",
    };

    // Active market is BTC at 91000, so ETH must still use ETH's own markPrice (3000)
    expect(
      resolvePositionMarkPrice(ethPos, markets, "m-btc", "91000"),
    ).toBe(3000);
    expect(calculatePositionMetrics(ethPos, 3000).pnl).toBe(1000);

    const activeOrders = filterActiveOpenOrders([
      {
        orderId: "o1",
        marketId: "m-eth",
        side: "BID",
        price: "2800",
        qty: "1",
        filledQty: "0.4",
        status: "PARTIALLY_FILLED",
        lockedMargin: "168",
      },
      {
        orderId: "o2",
        marketId: "m-eth",
        side: "ASK",
        price: "3200",
        qty: "1",
        filledQty: "1",
        status: "OPEN",
      },
    ]);
    expect(activeOrders).toHaveLength(1);
    expect(getOpenOrderLockedMargin(activeOrders[0]!)).toBe(168);

    const summary = computePortfolioSummary({
      wallet: { amountAvail: "1000", amountLocked: "168" },
      positions: [ethPos],
      openOrders: activeOrders,
      markets,
      activeMarket: markets[0],
      markPrice: "91000",
    });
    expect(summary.positionMargin).toBe(500);
    expect(summary.orderMargin).toBe(168);
    expect(summary.totalUnrealizedPnl).toBe(1000);
    expect(summary.totalEquity).toBe(2668);
  });
});

describe("apps/web WsStoreSync & persistent session guard", () => {
  afterEach(() => {
    mockStorage.clear();
    useAuthStore.getState().logout();
    useUserStore.getState().resetUserState();
  });

  it("syncs depth, trades, markPrice, and USER_SNAPSHOT/ORDER_UPDATE into stores", () => {
    const sentMessages: WsClientMessage[] = [];
    let connected = true;
    const messageListeners = new Set<(m: WsServerMessage) => void>();

    const mockClient = {
      isConnected: () => connected,
      onOpen: () => () => {},
      onMessage: (fn: (m: WsServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      },
      onClose: () => () => {},
      connect: () => {},
      disconnect: () => {
        connected = false;
      },
      reconnect: () => {},
      send: (msg: WsClientMessage) => {
        sentMessages.push(msg);
        return true;
      },
    };

    const sync = new WsStoreSync(mockClient as unknown as ConstructorParameters<typeof WsStoreSync>[0]);

    sync.handleMessage({
      channel: "markPrice:BTC",
      data: { baseToken: "BTC", markPrice: "90500", timestamp: Date.now() },
    } as WsServerMessage);
    expect(useMarketStore.getState().markPrice).toBe("90500");

    // Ignores non-positive mark price
    sync.handleMessage({
      channel: "markPrice:BTC",
      data: { baseToken: "BTC", markPrice: "-5", timestamp: Date.now() },
    } as WsServerMessage);
    expect(useMarketStore.getState().markPrice).toBe("90500");

    sync.handleMessage({
      channel: "user",
      data: {
        eventType: "USER_SNAPSHOT",
        balances: { available_bal: "2500", locked_bal: "100" },
        positions: [],
        openOrders: [
          {
            orderId: "ord-1",
            marketId: "m-btc",
            side: "BID",
            price: "88000",
            qty: "0.5",
            filledQty: "0",
            status: "OPEN",
          },
        ],
      },
    } as WsServerMessage);

    expect(useAuthStore.getState().wallet).toEqual({
      amountAvail: "2500",
      amountLocked: "100",
    });
    expect(useUserStore.getState().openOrders).toHaveLength(1);

    sync.handleMessage({
      channel: "user",
      data: {
        eventType: "ORDER_UPDATE",
        orderId: "ord-1",
        status: "FILLED",
        executeQty: "0.5",
      },
    } as WsServerMessage);
    expect(useUserStore.getState().openOrders).toHaveLength(0);
  });

  it("hydrates valid persisted sessions safely and cleans corrupted storage", () => {
    localStorage.setItem("perps_token", "tok-123");
    localStorage.setItem(
      "perps_user",
      JSON.stringify({ id: "u-1", username: "bob", token: "old" }),
    );
    expect(loadStoredSession()).toEqual({
      isAuthenticated: true,
      user: { id: "u-1", username: "bob", token: "tok-123" },
    });

    localStorage.setItem("perps_token", "tok-bad");
    localStorage.setItem("perps_user", "{broken-json");
    expect(loadStoredSession()).toEqual({
      isAuthenticated: false,
      user: null,
    });
    expect(localStorage.getItem("perps_token")).toBeNull();
  });

  it("logs out on 401 session check failure while keeping admin/market 403 isolated", async () => {
    const originalAdapter = api.defaults.adapter;
    try {
      useAuthStore.getState().login({
        id: "user-1",
        username: "alice",
        token: "jwt-alice",
      });
      expect(useAuthStore.getState().isAuthenticated).toBe(true);

      // 403 on /admin/market must NOT log out the trading user
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        if (config.url === "/admin/market") {
          const err = new Error("Forbidden");
          Object.assign(err, {
            isAxiosError: true,
            config,
            response: { status: 403, data: { message: "Forbidden" } },
          });
          throw err;
        }
        const err = new Error("Unauthorized");
        Object.assign(err, {
          isAxiosError: true,
          config,
          response: { status: 401, data: { message: "Session is no longer valid" } },
        });
        throw err;
      }) as AxiosAdapter;

      await expect(
        api.post("/admin/market", {}, { headers: { admin_secret: "bad" } }),
      ).rejects.toThrow();
      expect(useAuthStore.getState().isAuthenticated).toBe(true);

      // 401 on /me automatically logs out stale session
      await useAuthStore.getState().verifySession();
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().user).toBeNull();
    } finally {
      api.defaults.adapter = originalAdapter;
    }
  });
});

describe("production URL resolution", () => {
  it("uses explicit env vars first, same-origin proxy paths in prod, and localhost in dev", () => {
    expect(resolveApiBaseUrl("https://api.example.com/api/v1", true)).toBe(
      "https://api.example.com/api/v1",
    );
    expect(resolveApiBaseUrl("", true)).toBe("/api/v1");
    expect(resolveApiBaseUrl(undefined, false)).toBe(
      "http://localhost:3000/api/v1",
    );

    expect(
      resolveWsUrl("wss://ws.example.com", true, {
        protocol: "https:",
        host: "app.example.com",
      }),
    ).toBe("wss://ws.example.com");
    expect(
      resolveWsUrl("", true, {
        protocol: "https:",
        host: "1.2.3.4.sslip.io",
      }),
    ).toBe("wss://1.2.3.4.sslip.io/ws");
    expect(
      resolveWsUrl("", true, {
        protocol: "http:",
        host: "1.2.3.4:8080",
      }),
    ).toBe("ws://1.2.3.4:8080/ws");
    expect(resolveWsUrl(undefined, false, undefined)).toBe(
      "ws://localhost:3001",
    );
  });
});

describe("1-click demo login store flow", () => {
  afterEach(() => {
    useAuthStore.getState().logout();
    useAuthStore.setState({ demoLoading: false, demoError: null });
  });

  it("calls POST /demo-login, authenticates user, and hydrates initial paper margin", async () => {
    const originalAdapter = api.defaults.adapter;
    try {
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        if (config.url === "/demo-login") {
          return {
            data: {
              id: "u-demo-99",
              username: "demo_packbag1",
              token: "demo-jwt-99",
              initialMargin: "25000",
            },
            status: 201,
            statusText: "Created",
            headers: {},
            config,
          };
        }
        return {
          data: {},
          status: 200,
          statusText: "OK",
          headers: {},
          config,
        };
      }) as AxiosAdapter;

      const ok = await useAuthStore.getState().loginAsDemo();
      expect(ok).toBe(true);
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      expect(useAuthStore.getState().user).toEqual({
        id: "u-demo-99",
        username: "demo_packbag1",
        token: "demo-jwt-99",
      });
      expect(useAuthStore.getState().wallet).toEqual({
        amountAvail: "25000",
        amountLocked: "0",
      });
      expect(useAuthStore.getState().demoError).toBeNull();
    } finally {
      api.defaults.adapter = originalAdapter;
    }
  });

  it("surfaces backend rate-limit errors cleanly without logging in", async () => {
    const originalAdapter = api.defaults.adapter;
    try {
      api.defaults.adapter = (async (config: InternalAxiosRequestConfig) => {
        const err = new Error("Too Many Requests");
        Object.assign(err, {
          isAxiosError: true,
          config,
          response: {
            status: 429,
            data: { message: "Too many demo accounts created from this IP." },
          },
        });
        throw err;
      }) as AxiosAdapter;

      const ok = await useAuthStore.getState().loginAsDemo();
      expect(ok).toBe(false);
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().demoError).toContain("Too many demo accounts");
    } finally {
      api.defaults.adapter = originalAdapter;
    }
  });
});
