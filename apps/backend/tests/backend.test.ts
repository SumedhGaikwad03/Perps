import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import type { AddressInfo } from "node:net";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { createApp } from "../index";
import {
  CANDLE_CACHE_MAX_LIMIT,
  CANDLE_CACHE_TTL_SEC,
  CORS_EXPOSED_HEADERS,
  DEFAULT_PORT,
  DEFAULT_REDIS_URL,
  MIN_CANDLE_LOOKBACK_SEC,
  TRUST_PROXY_MODE,
  getAdminSecret,
  getCorsOptions,
  getJwtSecret,
  getPort,
  getRedisUrl,
  isCorsOriginAllowed,
} from "../src/config";
import {
  LoopbackTimeoutError,
  drainLoopback,
  getInstanceId,
  getPendingLoopbackCount,
  handleLoopbackMessage,
  isLoopbackRejected,
  loopback,
  loopbackClient,
  resetLoopbackShutdownState,
} from "../src/services/loopback";
import {
  dispatchLoopback,
  isInvalidJsonSyntaxError,
  isPayloadTooLargeError,
  sendUnexpectedError,
  trySendKnownHttpError,
} from "../src/http";
import {
  adminMiddleware,
  authMiddleware,
  getAuthenticatedUserId,
  requireUserId,
  setAuthenticatedUserId,
  verifyJwtFromRequest,
} from "../src/middleware/auth";
import { isExemptBotRequest } from "../src/middleware/rateLimit";
import { resolveMeSession } from "../src/routes/auth";
import { evaluateHealth } from "../src/routes/health";
import { mapCancelRejectionStatus } from "../src/routes/orders";
import {
  computeCandleLookbackStart,
  computeMarket24hStats,
  computePriceChangePercent24h,
  fetchInsuranceFundBalance,
  fetchMarketCandles,
  formatRecentTradeRows,
  normalizeCandleRows,
} from "../src/services/marketStats";
import { safeJsonParse } from "../src/services/redis";
import { parseQueryString } from "../src/validation";
import {
  validateCandlesQuery,
  validateCreateMarketBody,
  validateMarketTargetQuery,
  validateRecentTradesQuery,
} from "../src/routes/markets.validation";
import {
  validateCancelOrderInput,
  validateCreateOrderBody,
  validateExitPositionBody,
} from "../src/routes/orders.validation";

const TEST_JWT_SECRET = "backend-test-jwt-secret";
const TEST_ADMIN_SECRET = "backend-test-admin-secret";

function createMockResponse() {
  let statusCode = 200;
  let body: unknown;

  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  };

  return {
    res: res as unknown as Response,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

describe("apps/backend config guardrails", () => {
  const originalPort = process.env.PORT;
  const originalRedisUrl = process.env.REDIS_URL;
  const originalJwt = process.env.JWT_SECRET;
  const originalAdmin = process.env.ADMIN_SECRET;
  const originalCorsOrigin = process.env.CORS_ORIGIN;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;

    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;

    if (originalJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwt;

    if (originalAdmin === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = originalAdmin;

    if (originalCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
    else process.env.CORS_ORIGIN = originalCorsOrigin;

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  });

  it("defaults PORT and REDIS_URL and fails fast on invalid PORT or missing secrets", () => {
    delete process.env.PORT;
    delete process.env.REDIS_URL;
    expect(getPort()).toBe(DEFAULT_PORT);
    expect(getRedisUrl()).toBe(DEFAULT_REDIS_URL);

    process.env.PORT = "4000";
    expect(getPort()).toBe(4000);

    for (const badPort of ["abc", "0", "-1", "70000", "3.14"]) {
      process.env.PORT = badPort;
      expect(() => getPort()).toThrow("Invalid PORT environment variable");
    }

    delete process.env.JWT_SECRET;
    expect(() => getJwtSecret()).toThrow(
      "JWT_SECRET environment variable is required",
    );

    delete process.env.ADMIN_SECRET;
    expect(() => getAdminSecret()).toThrow(
      "ADMIN_SECRET environment variable is required",
    );
  });

  it("evaluates CORS origins and exposes proxy/CORS policy via createApp without booting", async () => {
    process.env.CORS_ORIGIN =
      "https://packbag.sumedhgaikwad.com, https://www.packbag.sumedhgaikwad.com";
    process.env.NODE_ENV = "production";

    expect(isCorsOriginAllowed(undefined)).toBe(true);
    expect(isCorsOriginAllowed("https://packbag.sumedhgaikwad.com")).toBe(true);
    expect(isCorsOriginAllowed("https://evil.example.com")).toBe(false);

    delete process.env.CORS_ORIGIN;
    expect(isCorsOriginAllowed("http://localhost:5173")).toBe(false);

    process.env.NODE_ENV = "development";
    expect(isCorsOriginAllowed("http://localhost:5173")).toBe(true);
    expect(isCorsOriginAllowed("https://evil.example.com")).toBe(false);

    process.env.CORS_ORIGIN = "https://packbag.sumedhgaikwad.com";
    const corsOptions = getCorsOptions();
    expect(corsOptions.credentials).toBe(true);
    expect(corsOptions.exposedHeaders).toEqual(CORS_EXPOSED_HEADERS);

    const app = createApp();
    expect(app.get("trust proxy")).toBe(TRUST_PROXY_MODE);

    const server = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
      },
    );

    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://packbag.sumedhgaikwad.com",
          "Access-Control-Request-Method": "POST",
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(
        "https://packbag.sumedhgaikwad.com",
      );
      expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("apps/backend validation", () => {
  it("trims order, cancel, and exit ids and handles numeric 0 market price", () => {
    const order = validateCreateOrderBody({
      marketId: "  mkt-1  ",
      qty: " 1.5 ",
      side: "BID",
      orderType: "MARKET",
      price: 0,
      leverage: 5,
    });
    expect(order).toEqual({
      ok: true,
      data: {
        marketId: "mkt-1",
        qty: "1.5",
        side: "BID",
        leverage: "5",
        orderType: "MARKET",
        price: undefined,
        timeInForce: "GTC",
        reduceOnly: false,
      },
    });

    const limitMissingPrice = validateCreateOrderBody({
      marketId: "mkt-1",
      qty: "1",
      side: "BID",
      orderType: "LIMIT",
      price: 0,
    });
    expect(limitMissingPrice).toEqual({
      ok: false,
      status: 400,
      message: "Invalid price",
    });

    const maxAllowedLev = validateCreateOrderBody({
      marketId: "mkt-1",
      qty: "1",
      side: "BID",
      orderType: "MARKET",
      leverage: 20,
    });
    expect(maxAllowedLev.ok).toBe(true);

    for (const overLev of [20.01, "21", 50]) {
      const overMaxLev = validateCreateOrderBody({
        marketId: "mkt-1",
        qty: "1",
        side: "BID",
        orderType: "MARKET",
        leverage: overLev,
      });
      expect(overMaxLev).toEqual({
        ok: false,
        status: 400,
        message: "Leverage cannot exceed 20x",
      });
    }

    const cancel = validateCancelOrderInput(
      { orderId: " ord-1 " },
      { marketId: " mkt-1 ", side: "ASK" },
    );
    expect(cancel).toEqual({
      ok: true,
      data: { orderId: "ord-1", marketId: "mkt-1", side: "ASK" },
    });

    const exit = validateExitPositionBody({
      marketId: " mkt-1 ",
      qty: " 2.5 ",
    });
    expect(exit).toEqual({
      ok: true,
      data: { marketId: "mkt-1", qty: "2.5" },
    });
  });

  it("normalizes baseToken casing for market creation and blocks array query params", () => {
    const market = validateCreateMarketBody({
      symbol: " SOL_USDC ",
      slug: " sol_usdc ",
      baseToken: " sol ",
      tickSize: " 0.1 ",
      stepSize: " 0.01 ",
    });
    expect(market).toEqual({
      ok: true,
      data: {
        symbol: "SOL_USDC",
        slug: "sol_usdc",
        baseToken: "SOL",
        imgUrl: undefined,
        tickSize: "0.1",
        stepSize: "0.01",
      },
    });

    expect(
      validateMarketTargetQuery({ id: "  mkt-depth  " }),
    ).toEqual({
      ok: true,
      data: { marketId: "mkt-depth", symbol: "" },
    });
    expect(validateMarketTargetQuery({ marketId: ["a"] })).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(validateMarketTargetQuery({})).toMatchObject({
      ok: false,
      status: 400,
    });

    expect(parseQueryString(["BTC"])).toBe("");
    expect(parseQueryString("  BTC_USDC  ")).toBe("BTC_USDC");
  });

  it("validates /market/candles and /market/trades query params and normalizes rows", () => {
    expect(
      validateCandlesQuery({ marketId: " mkt-1 ", interval: "15m", limit: "999" }),
    ).toEqual({
      ok: true,
      data: {
        marketId: "mkt-1",
        symbol: "",
        interval: "15m",
        bucketSeconds: 900,
        limit: 500,
      },
    });

    expect(validateCandlesQuery({ symbol: "BTC_USDC" })).toEqual({
      ok: true,
      data: {
        marketId: "",
        symbol: "BTC_USDC",
        interval: "1m",
        bucketSeconds: 60,
        limit: 300,
      },
    });

    expect(
      validateCandlesQuery({ marketId: "mkt-1", interval: "2m" }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      validateCandlesQuery({ marketId: "mkt-1", limit: "abc" }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      validateCandlesQuery({ marketId: ["mkt-1"] }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(validateCandlesQuery({})).toMatchObject({ ok: false, status: 400 });

    expect(
      validateRecentTradesQuery({ symbol: "ETH_USDC", limit: "250" }),
    ).toEqual({
      ok: true,
      data: { marketId: "", symbol: "ETH_USDC", limit: 100 },
    });
    expect(
      validateRecentTradesQuery({ marketId: "m1", limit: "3.5" }),
    ).toMatchObject({ ok: false, status: 400 });

    expect(
      normalizeCandleRows([
        {
          time: 1700000040n,
          open: 89000,
          high: 89100,
          low: 88950,
          close: 89050,
          volume: 4.5,
        },
      ]),
    ).toEqual([
      {
        time: 1700000040,
        open: 89000,
        high: 89100,
        low: 88950,
        close: 89050,
        volume: 4.5,
      },
    ]);

    expect(
      formatRecentTradeRows([
        {
          price: "89050",
          qty: "0.25",
          createdAt: new Date(1700000040000),
          maker_order_id: "m-1",
          taker_order_id: "t-1",
          taker_order: { orderSide: "ASK" },
        },
      ]),
    ).toEqual([
      {
        price: "89050",
        qty: "0.25",
        timestamp: 1700000040000,
        side: "SELL",
        makerOrderId: "m-1",
        takerOrderId: "t-1",
      },
    ]);
  });
});

describe("apps/backend auth middleware", () => {
  const originalJwt = process.env.JWT_SECRET;
  const originalAdmin = process.env.ADMIN_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.ADMIN_SECRET = TEST_ADMIN_SECRET;
  });

  afterAll(() => {
    if (originalJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwt;

    if (originalAdmin === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = originalAdmin;
  });

  it("accepts valid user JWTs and rejects non-string userId claims or duplicate token arrays", () => {
    const validToken = jwt.sign({ userId: "user-123" }, TEST_JWT_SECRET, {
      expiresIn: "1h",
    });
    const numericClaim = jwt.sign({ userId: 42 }, TEST_JWT_SECRET, {
      expiresIn: "1h",
    });

    const reqValid = {
      headers: { authorization: `Bearer ${validToken}` },
    } as unknown as Request;
    const mockValid = createMockResponse();
    let nextCalled = false;
    authMiddleware(reqValid, mockValid.res, (() => {
      nextCalled = true;
    }) as NextFunction);
    expect(nextCalled).toBe(true);
    expect(getAuthenticatedUserId(reqValid)).toBe("user-123");

    // Verify per-request JWT verification is cached across rate-limiter + authMiddleware.
    const verifySpy = spyOn(jwt, "verify");
    try {
      const cachedReq = {
        headers: { authorization: `Bearer ${validToken}` },
      } as unknown as Request;
      expect(isExemptBotRequest(cachedReq)).toBe(false);
      expect(verifyJwtFromRequest(cachedReq)).toBe("user-123");
      const mockCached = createMockResponse();
      authMiddleware(cachedReq, mockCached.res, (() => {}) as NextFunction);
      expect(getAuthenticatedUserId(cachedReq)).toBe("user-123");
      expect(verifySpy).toHaveBeenCalledTimes(1);
    } finally {
      verifySpy.mockRestore();
    }

    for (const headers of [
      { token: numericClaim },
      { token: ["dup-a", "dup-b"] },
      {},
    ]) {
      const reqBad = { headers } as unknown as Request;
      const mockBad = createMockResponse();
      let badNext = false;
      authMiddleware(reqBad, mockBad.res, (() => {
        badNext = true;
      }) as NextFunction);
      expect(badNext).toBe(false);
      expect(mockBad.getStatus()).toBe(403);
    }
  });

  it("verifies admin_secret and x-admin-token via constant-time check without JWT fallback", () => {
    const adminSignedJwt = jwt.sign({ userId: "admin" }, TEST_ADMIN_SECRET, {
      expiresIn: "1h",
    });

    for (const headers of [
      { admin_secret: TEST_ADMIN_SECRET },
      { "x-admin-token": TEST_ADMIN_SECRET },
    ]) {
      const req = { headers } as unknown as Request;
      const mock = createMockResponse();
      let ok = false;
      adminMiddleware(req, mock.res, (() => {
        ok = true;
      }) as NextFunction);
      expect(ok).toBe(true);
      expect(getAuthenticatedUserId(req)).toBeNull();
    }

    for (const headers of [
      { token: TEST_ADMIN_SECRET },
      { admin_secret: adminSignedJwt },
      { admin_secret: "wrong" },
      { admin_secret: ["a", "b"] },
    ]) {
      const req = { headers } as unknown as Request;
      const mock = createMockResponse();
      let ok = false;
      adminMiddleware(req, mock.res, (() => {
        ok = true;
      }) as NextFunction);
      expect(ok).toBe(false);
      expect(mock.getStatus()).toBe(403);
    }
  });

  it("requireUserId guards missing userId with 401", () => {
    const missingMock = createMockResponse();
    expect(requireUserId({} as Request, missingMock.res)).toBeNull();
    expect(missingMock.getStatus()).toBe(401);

    const okMock = createMockResponse();
    const okReq = {} as Request;
    setAuthenticatedUserId(okReq, "user-1");
    expect(requireUserId(okReq, okMock.res)).toBe("user-1");
  });

  it("resolveMeSession verifies user existence and rejects deleted/missing users with 401", async () => {
    const missingMock = createMockResponse();
    await resolveMeSession(undefined, missingMock.res, async () => null);
    expect(missingMock.getStatus()).toBe(401);

    const deletedMock = createMockResponse();
    await resolveMeSession("ghost-user", deletedMock.res, async () => null);
    expect(deletedMock.getStatus()).toBe(401);

    const activeMock = createMockResponse();
    await resolveMeSession("user-1", activeMock.res, async (id) => ({
      id,
      username: "alice",
    }));
    expect(activeMock.getStatus()).toBe(200);
    expect(activeMock.getBody()).toEqual({ id: "user-1", username: "alice" });
  });
});

describe("apps/backend market 24h stats", () => {
  it("computes volume, high, and low using Decimal without float drift", () => {
    const stats = computeMarket24hStats(
      [
        { price: "0.1", qty: "0.2" },
        { price: "0.3", qty: "1.0" },
      ],
      "0.25",
      "0.2",
    );
    expect(stats).toEqual({
      high24h: "0.3",
      low24h: "0.1",
      volume24h: "0.32",
    });

    const emptyStats = computeMarket24hStats([], "0", "95.5");
    expect(emptyStats).toEqual({
      high24h: "95.5",
      low24h: "95.5",
      volume24h: "0.00",
    });

    // include wide price-range fills even when baseline > 100 (no outlier skipping)
    const wideRangeStats = computeMarket24hStats(
      [
        { price: "10", qty: "2" },
        { price: "2000", qty: "0.5" },
      ],
      "200",
      "200",
    );
    expect(wideRangeStats).toEqual({
      high24h: "2000",
      low24h: "10",
      volume24h: "1020.00",
    });

    expect(
      computePriceChangePercent24h(
        [{ price: "100" }, { price: "105" }],
        "105",
        "105",
      ),
    ).toBe("+5.00%");
    expect(
      computePriceChangePercent24h([{ price: "100" }], "98.5", "0"),
    ).toBe("-1.50%");
    expect(computePriceChangePercent24h([], "100", "100")).toBeUndefined();
  });
});

describe("apps/backend per-instance loopback pub/sub", () => {
  let xAddSpy: ReturnType<typeof spyOn> | null = null;

  afterEach(() => {
    xAddSpy?.mockRestore();
    xAddSpy = null;
  });

  it("encodes instanceId in loopbackId, correlates SUCCESS and REJECTED replies, and ignores malformed JSON", async () => {
    let sentLoopbackId = "";
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      async (_stream, _id, fields) => {
        sentLoopbackId = (fields as { loopbackId: string }).loopbackId;
        return "1-0";
      },
    );

    const pendingSuccess = loopback({
      messageType: "ON_RAMP",
      userId: "u1",
      amount: "100",
    });

    await Promise.resolve();
    expect(sentLoopbackId.startsWith(`${getInstanceId()}:`)).toBe(true);
    expect(getPendingLoopbackCount()).toBe(1);

    handleLoopbackMessage("not-json");
    handleLoopbackMessage(
      JSON.stringify({
        loopbackId: sentLoopbackId,
        status: "SUCCESS",
        data: { available_bal: "100", locked_bal: "0" },
        error: "",
      }),
    );

    const reply = await pendingSuccess;
    expect(reply).toEqual({ available_bal: "100", locked_bal: "0" });
    expect(getPendingLoopbackCount()).toBe(0);

    const pendingReject = loopback({
      messageType: "OFF_RAMP",
      userId: "u1",
      amount: "50",
    });
    await Promise.resolve();
    handleLoopbackMessage(
      JSON.stringify({
        loopbackId: sentLoopbackId,
        status: "REJECTED",
        data: "",
        error: "INSUFFICIENT_FUNDS",
      }),
    );

    const rejected = await pendingReject;
    expect(isLoopbackRejected(rejected)).toBe(true);
    expect(rejected).toEqual({
      status: "REJECTED",
      error: "INSUFFICIENT_FUNDS",
    });
  });

  it("maps loopback rejections cleanly via dispatchLoopback", async () => {
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      async (_stream, _id, fields) => {
        const id = (fields as { loopbackId: string }).loopbackId;
        queueMicrotask(() => {
          handleLoopbackMessage(
            JSON.stringify({
              loopbackId: id,
              status: "REJECTED",
              data: "",
              error: "MARKET_NOT_FOUND_BRO",
            }),
          );
        });
        return "1-0";
      },
    );

    const mock = createMockResponse();
    const res = await dispatchLoopback(
      mock.res,
      {
        messageType: "CREATE_ORDER",
        userId: "u1",
        orderId: "o1",
        marketId: "m1",
        qty: "1",
        orderType: "MARKET",
        leverage: "1",
        timeInForce: "IOC",
        side: "BID",
        reduceOnly: false,
      },
      {
        mapRejectionStatus: (err) =>
          err === "MARKET_NOT_FOUND_BRO" ? 404 : 400,
      },
    );

    expect(res).toEqual({ ok: false });
    expect(mock.getStatus()).toBe(404);
    expect(mock.getBody()).toEqual({ message: "MARKET_NOT_FOUND_BRO" });

    expect(mapCancelRejectionStatus("MARKET_DOES_NOT_EXISTS_BRO")).toBe(404);
    expect(
      mapCancelRejectionStatus("THE_ORDER_WAS_NOT_FOUND_OR_FILLED"),
    ).toBe(404);
    expect(
      mapCancelRejectionStatus("THE PROVIDED SIDE IS NOT VAILD VRO "),
    ).toBe(400);
  });

  it("arms timeout before xAdd resolves and cleans up when xAdd fails", async () => {
    // stalled xAdd (never resolves) must still hit the timeout
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      () => new Promise<string>(() => {}),
    );
    await expect(
      loopback({ messageType: "ON_RAMP", userId: "u1", amount: "10" }, 25),
    ).rejects.toThrow("Engine loopback timed out after 25ms");
    expect(getPendingLoopbackCount()).toBe(0);

    // failing xAdd must clear timer and reject promptly
    xAddSpy.mockRestore();
    xAddSpy = spyOn(loopbackClient, "xAdd").mockRejectedValue(
      new Error("Redis write failed"),
    );
    await expect(
      loopback({ messageType: "ON_RAMP", userId: "u1", amount: "10" }),
    ).rejects.toThrow("Redis write failed");
    expect(getPendingLoopbackCount()).toBe(0);
  });

  it("drains in-flight loopback promises before shutdown", async () => {
    let inflightId = "";
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      async (_stream, _id, fields) => {
        inflightId = (fields as { loopbackId: string }).loopbackId;
        return "1-0";
      },
    );

    const inflight = loopback({
      messageType: "ON_RAMP",
      userId: "u1",
      amount: "10",
    });
    await Promise.resolve();
    expect(getPendingLoopbackCount()).toBe(1);

    let drained = false;
    const drainPromise = drainLoopback(500).then(() => {
      drained = true;
    });

    await Bun.sleep(10);
    expect(drained).toBe(false);

    handleLoopbackMessage(
      JSON.stringify({
        loopbackId: inflightId,
        status: "SUCCESS",
        data: { ok: true },
        error: "",
      }),
    );

    await Promise.all([inflight, drainPromise]);
    expect(drained).toBe(true);
    expect(getPendingLoopbackCount()).toBe(0);
  });
});

describe("backend health check", () => {
  it("reports ok when postgres and redis respond and degraded when either fails", async () => {
    const healthy = await evaluateHealth({
      checkPostgres: async () => [{ "?column?": 1 }],
      checkRedis: async () => "PONG",
    });
    expect(healthy).toEqual({ ok: true, postgres: "up", redis: "up" });

    const degradedRedis = await evaluateHealth({
      checkPostgres: async () => [{ "?column?": 1 }],
      checkRedis: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(degradedRedis).toEqual({
      ok: false,
      postgres: "up",
      redis: "down",
    });
  });
});

describe("backend boundary safety & error mapping", () => {
  let xAddSpy: ReturnType<typeof spyOn> | null = null;

  afterEach(() => {
    xAddSpy?.mockRestore();
    xAddSpy = null;
  });

  it("rejects non-object JSON values in safeJsonParse and enforces shape guards", () => {
    expect(safeJsonParse('{"available_bal":"10"}')).toEqual({
      available_bal: "10",
    });
    expect(safeJsonParse("123")).toBeNull();
    expect(safeJsonParse("true")).toBeNull();
    expect(safeJsonParse("null")).toBeNull();
    expect(safeJsonParse("[1,2,3]")).toBeNull();
    expect(
      safeJsonParse(
        '{"available_bal":10}',
        (o) => typeof o.available_bal === "string",
      ),
    ).toBeNull();
  });

  it("falls back to Postgres on Redis failure in fetchInsuranceFundBalance without swallowing DB failures", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fallback = await fetchInsuranceFundBalance({
        readRedisBalance: async () => {
          throw new Error("Redis down");
        },
        readDbBalance: async () => "42.5",
      });
      expect(fallback).toBe("42.5");
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }

    await expect(
      fetchInsuranceFundBalance({
        readRedisBalance: async () => null,
        readDbBalance: async () => {
          throw new Error("Postgres offline");
        },
      }),
    ).rejects.toThrow("Postgres offline");
  });

  it("maps LoopbackTimeoutError to HTTP 504 and invokes onFailure before responding", async () => {
    resetLoopbackShutdownState();
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      () => new Promise<string>(() => {}),
    );
    await expect(
      loopback({ messageType: "ON_RAMP", userId: "u1", amount: "10" }, 15),
    ).rejects.toBeInstanceOf(LoopbackTimeoutError);

    const mock = createMockResponse();
    sendUnexpectedError(mock.res, new LoopbackTimeoutError("id-1", 100));
    expect(mock.getStatus()).toBe(504);

    expect(isPayloadTooLargeError({ type: "entity.too.large" })).toBe(true);
    expect(isPayloadTooLargeError({ status: 413 })).toBe(true);
    expect(isPayloadTooLargeError(new Error("other"))).toBe(false);

    const bodySyntaxErr = Object.assign(new SyntaxError("bad"), { body: "" });
    expect(isInvalidJsonSyntaxError(bodySyntaxErr)).toBe(true);
    expect(isInvalidJsonSyntaxError(new SyntaxError("bad"))).toBe(false);

    const headersSentRes = { headersSent: true } as Response;
    expect(trySendKnownHttpError(headersSentRes, bodySyntaxErr)).toBe(true);

    let rolledBack = false;
    xAddSpy.mockRestore();
    xAddSpy = spyOn(loopbackClient, "xAdd").mockImplementation(
      async (_stream, _id, fields) => {
        const id = (fields as { loopbackId: string }).loopbackId;
        queueMicrotask(() => {
          handleLoopbackMessage(
            JSON.stringify({
              loopbackId: id,
              status: "REJECTED",
              error: "MARKET_ALREADY_EXISTS",
            }),
          );
        });
        return "1-0";
      },
    );
    const rejMock = createMockResponse();
    const res = await dispatchLoopback(
      rejMock.res,
      { messageType: "ON_RAMP", userId: "u1", amount: "1" },
      {
        onFailure: async () => {
          rolledBack = true;
        },
      },
    );
    expect(res).toEqual({ ok: false });
    expect(rolledBack).toBe(true);
    expect(rejMock.getStatus()).toBe(400);
  });

  it("computes bucket-aligned candle lookback bounds with 72h floor", () => {
    // 1m bars at limit 300 => 300*60*4 = 72000s < MIN_CANDLE_LOOKBACK_SEC (259200s)
    const now1m = (1_700_000_000 + 37) * 1000;
    const since1m = computeCandleLookbackStart(60, 300, now1m);
    expect(since1m.getTime() % (60 * 1000)).toBe(0);
    expect(Math.floor(now1m / 1000) - Math.floor(since1m.getTime() / 1000)).toBeGreaterThanOrEqual(
      MIN_CANDLE_LOOKBACK_SEC,
    );
    expect(Math.floor(now1m / 1000) - Math.floor(since1m.getTime() / 1000)).toBeLessThan(
      MIN_CANDLE_LOOKBACK_SEC + 60,
    );

    // 1h bars at limit 500 => 500*3600*4 = 7,200,000s > MIN_CANDLE_LOOKBACK_SEC
    const now1h = (1_700_000_000 + 1234) * 1000;
    const since1h = computeCandleLookbackStart(3600, 500, now1h);
    expect(since1h.getTime() % (3600 * 1000)).toBe(0);
    const expectedSince1h =
      Math.floor((Math.floor(now1h / 1000) - 3600 * 500 * 4) / 3600) * 3600;
    expect(since1h.getTime()).toBe(expectedSince1h * 1000);
  });

  it("serves cached candle slices on hit without querying Postgres", async () => {
    let queryCalls = 0;
    const bars = [
      { time: 60, open: 100, high: 101, low: 99, close: 100.5, volume: 2 },
      { time: 120, open: 100.5, high: 102, low: 100, close: 101, volume: 3 },
      { time: 180, open: 101, high: 103, low: 101, close: 102.5, volume: 4 },
    ];

    const res = await fetchMarketCandles("mkt-hit", 60, 2, {
      readCache: async (key) => {
        expect(key).toBe("cache:candles:mkt-hit:60");
        return JSON.stringify({ candles: bars });
      },
      writeCache: async () => {
        throw new Error("should not write on cache hit");
      },
      queryCandles: async () => {
        queryCalls += 1;
        return [];
      },
    });

    expect(queryCalls).toBe(0);
    expect(res).toEqual(bars.slice(-2));
  });

  it("queries Postgres at CANDLE_CACHE_MAX_LIMIT on miss and stores { candles } envelope", async () => {
    const fixedNow = 1_700_000_025_000;
    const expectedSince = computeCandleLookbackStart(
      3600,
      CANDLE_CACHE_MAX_LIMIT,
      fixedNow,
    );
    const fullBars = Array.from({ length: 60 }, (_, idx) => ({
      time: 1_699_000_000 + idx * 3600,
      open: 100 + idx,
      high: 102 + idx,
      low: 99 + idx,
      close: 101 + idx,
      volume: 10 + idx,
    }));

    let queriedLimit = 0;
    let queriedSinceMs = 0;
    let writtenKey = "";
    let writtenBody = "";
    let writtenTtl = 0;

    const sliced = await fetchMarketCandles("mkt-miss", 3600, 50, {
      readCache: async () => null,
      writeCache: async (key, value, ttlSec) => {
        writtenKey = key;
        writtenBody = value;
        writtenTtl = ttlSec;
      },
      queryCandles: async (_marketId, _bucket, sinceDate, fetchLimit) => {
        queriedLimit = fetchLimit;
        queriedSinceMs = sinceDate.getTime();
        return fullBars;
      },
      now: () => fixedNow,
    });

    expect(queriedLimit).toBe(CANDLE_CACHE_MAX_LIMIT);
    expect(queriedSinceMs).toBe(expectedSince.getTime());
    expect(writtenKey).toBe("cache:candles:mkt-miss:3600");
    expect(writtenTtl).toBe(CANDLE_CACHE_TTL_SEC);
    expect(JSON.parse(writtenBody)).toEqual({ candles: fullBars });
    expect(sliced).toEqual(fullBars.slice(-50));
  });

  it("falls back to Postgres on corrupt cache, bare arrays, or Redis errors", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const fallbackBars = [
      { time: 600, open: 50, high: 52, low: 49, close: 51, volume: 1 },
    ];

    try {
      for (const badRaw of [
        "not-json",
        "[1, 2, 3]",
        JSON.stringify({ candles: [{ time: "bad", open: 1 }] }),
        JSON.stringify({
          candles: [{ time: 600, open: -1, high: 2, low: 1, close: 1, volume: 0 }],
        }),
      ]) {
        const res = await fetchMarketCandles("mkt-corrupt", 60, 10, {
          readCache: async () => badRaw,
          writeCache: async () => {},
          queryCandles: async () => fallbackBars,
        });
        expect(res).toEqual(fallbackBars);
      }

      const errFallback = await fetchMarketCandles("mkt-redis-err", 60, 10, {
        readCache: async () => {
          throw new Error("Redis read failed");
        },
        writeCache: async () => {
          throw new Error("Redis write failed");
        },
        queryCandles: async () => fallbackBars,
      });
      expect(errFallback).toEqual(fallbackBars);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("coalesces concurrent cache misses and clears in-flight entry afterward", async () => {
    let queryCalls = 0;
    let readCalls = 0;
    let writeCalls = 0;
    let resolveDb!: (rows: typeof dbRows) => void;

    const dbRows = [
      { time: 60, open: 10, high: 12, low: 9, close: 11, volume: 1 },
      { time: 120, open: 11, high: 13, low: 10, close: 12, volume: 2 },
      { time: 180, open: 12, high: 14, low: 11, close: 13, volume: 3 },
    ];

    const sharedDeps = {
      readCache: async () => {
        readCalls += 1;
        return null;
      },
      writeCache: async () => {
        writeCalls += 1;
      },
      queryCandles: () => {
        queryCalls += 1;
        return new Promise<typeof dbRows>((resolve) => {
          resolveDb = resolve;
        });
      },
    };

    const p1 = fetchMarketCandles("mkt-stampede", 60, 2, sharedDeps);
    const p2 = fetchMarketCandles("mkt-stampede", 60, 3, sharedDeps);
    const p3 = fetchMarketCandles("mkt-stampede", 60, 1, sharedDeps);

    await Bun.sleep(5);
    expect(readCalls).toBe(1);
    expect(queryCalls).toBe(1);
    resolveDb(dbRows);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(dbRows.slice(-2));
    expect(r2).toEqual(dbRows);
    expect(r3).toEqual(dbRows.slice(-1));
    expect(writeCalls).toBe(1);

    // Subsequent miss must run a fresh query rather than sticking to completed promise
    let secondQueryCalls = 0;
    await fetchMarketCandles("mkt-stampede", 60, 2, {
      readCache: async () => null,
      writeCache: async () => {},
      queryCandles: async () => {
        secondQueryCalls += 1;
        return dbRows;
      },
    });
    expect(secondQueryCalls).toBe(1);
  });

  it("anchors candle lookback to latest fill when a paused market has no fills inside recent window", async () => {
    const fixedNow = 1_700_800_000_000;
    const latestFill = new Date(1_700_000_000_000);
    const anchoredSince = computeCandleLookbackStart(
      60,
      CANDLE_CACHE_MAX_LIMIT,
      latestFill.getTime(),
    );
    const historicalBars = [
      { time: 1_699_999_980, open: 90, high: 92, low: 89, close: 91, volume: 4 },
    ];
    const seenSinceMs: number[] = [];

    const bars = await fetchMarketCandles("mkt-idle", 60, 300, {
      readCache: async () => null,
      writeCache: async () => {},
      now: () => fixedNow,
      queryLatestFillTime: async () => latestFill,
      queryCandles: async (_marketId, _bucket, sinceDate) => {
        seenSinceMs.push(sinceDate.getTime());
        return seenSinceMs.length === 1 ? [] : historicalBars;
      },
    });

    expect(seenSinceMs).toHaveLength(2);
    expect(seenSinceMs[1]).toBe(anchoredSince.getTime());
    expect(bars).toEqual(historicalBars);

    // Brand-new markets with zero fills must stop after checking latest fill without looping
    let emptyQueries = 0;
    const emptyBars = await fetchMarketCandles("mkt-empty", 60, 300, {
      readCache: async () => null,
      writeCache: async () => {},
      now: () => fixedNow,
      queryLatestFillTime: async () => null,
      queryCandles: async () => {
        emptyQueries += 1;
        return [];
      },
    });
    expect(emptyQueries).toBe(1);
    expect(emptyBars).toEqual([]);
  });
});
