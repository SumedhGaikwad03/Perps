import type { Response } from "express";
import {
  SUPPORTED_BASE_TOKEN,
  safeDecimal,
  type BaseToken,
  type OrderType,
  type TimeInForce,
  type orderSide,
  type toEngine,
} from "common";
import { isLoopbackRejected, loopback } from "./services/loopback";
import type { EngineLoopbackSuccess } from "./types";

export interface ValidatedCreateOrder {
  marketId: string;
  qty: string;
  side: orderSide;
  leverage: string;
  orderType: OrderType;
  price?: string;
  timeInForce: TimeInForce;
  reduceOnly: boolean;
}

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string };

export function sendError(
  res: Response,
  status: number,
  message: string,
  details?: string,
) {
  return res.status(status).json(details ? { message, details } : { message });
}

export function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

// rejects array/object query params like ?symbol[]=BTC before hitting prisma
export function parseQueryString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveScalar(value: unknown): string | null {
  if (
    value === null ||
    value === undefined ||
    Array.isArray(value) ||
    typeof value === "object" ||
    typeof value === "boolean"
  ) {
    return null;
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = safeDecimal(str);
  if (!parsed || parsed.lte(0)) {
    return null;
  }
  return str;
}

function isMissingOrZeroScalar(value: unknown): boolean {
  if (value === undefined || value === null || value === 0 || value === "") {
    return true;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return true;
    return safeDecimal(trimmed)?.isZero() ?? false;
  }
  return false;
}

export function validateCreateOrderBody(
  rawBody: unknown,
): ValidationResult<ValidatedCreateOrder> {
  if (!isObjectRecord(rawBody)) {
    return { ok: false, status: 400, message: "Invalid request body" };
  }

  const {
    marketId,
    qty,
    side,
    leverage = 1,
    orderType,
    timeInForce = "GTC",
    reduceOnly = false,
    price,
  } = rawBody;

  if (typeof marketId !== "string" || marketId.trim() === "") {
    return { ok: false, status: 400, message: "Invalid marketId" };
  }

  if (side !== "BID" && side !== "ASK") {
    return { ok: false, status: 400, message: "Invalid order side" };
  }

  if (orderType !== "LIMIT" && orderType !== "MARKET") {
    return { ok: false, status: 400, message: "Invalid orderType" };
  }

  if (timeInForce !== "GTC" && timeInForce !== "FOK" && timeInForce !== "IOC") {
    return { ok: false, status: 400, message: "Invalid timeInForce" };
  }

  if (
    rawBody.reduceOnly !== undefined &&
    typeof rawBody.reduceOnly !== "boolean"
  ) {
    return { ok: false, status: 400, message: "Invalid reduceOnly type" };
  }

  const qtyStr = parsePositiveScalar(qty);
  if (!qtyStr) {
    return { ok: false, status: 400, message: "Invalid quantity" };
  }

  const leverageStr = parsePositiveScalar(leverage);
  if (!leverageStr) {
    return { ok: false, status: 400, message: "Invalid leverage" };
  }

  let priceStr: string | undefined;
  if (orderType === "LIMIT") {
    const parsedPrice = parsePositiveScalar(price);
    if (!parsedPrice) {
      return { ok: false, status: 400, message: "Invalid price" };
    }
    priceStr = parsedPrice;
  } else if (!isMissingOrZeroScalar(price)) {
    const parsedPrice = parsePositiveScalar(price);
    if (!parsedPrice) {
      return { ok: false, status: 400, message: "Invalid price" };
    }
    priceStr = parsedPrice;
  }

  return {
    ok: true,
    data: {
      marketId: marketId.trim(),
      qty: qtyStr,
      side,
      leverage: leverageStr,
      orderType,
      price: priceStr,
      timeInForce,
      reduceOnly: Boolean(reduceOnly),
    },
  };
}

export function validateCancelOrderInput(
  rawParams: unknown,
  rawBody: unknown,
): ValidationResult<{ orderId: string; marketId: string; side: orderSide }> {
  const params = isObjectRecord(rawParams) ? rawParams : {};
  const body = isObjectRecord(rawBody) ? rawBody : {};

  const orderId = params.orderId;
  const marketId = body.marketId;
  const side = body.side;

  // keep 404 when orderId or marketId is missing to match existing API contract
  if (
    typeof orderId !== "string" ||
    !orderId.trim() ||
    typeof marketId !== "string" ||
    !marketId.trim()
  ) {
    return {
      ok: false,
      status: 404,
      message: "marketId and orderId are required",
    };
  }

  if (side !== "BID" && side !== "ASK") {
    return { ok: false, status: 400, message: "Invalid order side" };
  }

  return {
    ok: true,
    data: {
      orderId: orderId.trim(),
      marketId: marketId.trim(),
      side,
    },
  };
}

export function validateExitPositionBody(
  rawBody: unknown,
): ValidationResult<{ marketId: string; qty: string }> {
  if (!isObjectRecord(rawBody)) {
    return { ok: false, status: 400, message: "Invalid request body" };
  }

  const { marketId, qty } = rawBody;
  if (typeof marketId !== "string" || marketId.trim() === "") {
    return { ok: false, status: 400, message: "marketId is required" };
  }

  const qtyStr = parsePositiveScalar(qty);
  if (!qtyStr) {
    return { ok: false, status: 400, message: "Invalid quantity" };
  }

  return {
    ok: true,
    data: {
      marketId: marketId.trim(),
      qty: qtyStr,
    },
  };
}

export function validateCollateralBody(
  rawBody: unknown,
  invalidMessage: string,
): ValidationResult<{ amount: string }> {
  if (!isObjectRecord(rawBody)) {
    return { ok: false, status: 400, message: invalidMessage };
  }

  const amountStr = parsePositiveScalar(rawBody.amount);
  if (!amountStr) {
    return { ok: false, status: 400, message: invalidMessage };
  }

  return { ok: true, data: { amount: amountStr } };
}

export function validateAuthBody(
  rawBody: unknown,
): ValidationResult<{ username: string; password: string }> {
  if (!isObjectRecord(rawBody)) {
    return {
      ok: false,
      status: 400,
      message: "Username and password are required",
    };
  }

  const { username, password } = rawBody;
  if (
    typeof username !== "string" ||
    username.trim() === "" ||
    typeof password !== "string" ||
    password === ""
  ) {
    return {
      ok: false,
      status: 400,
      message: "Username and password are required",
    };
  }

  return { ok: true, data: { username: username.trim(), password } };
}

export interface ValidatedCreateMarket {
  symbol: string;
  slug: string;
  baseToken: BaseToken;
  imgUrl?: string;
  tickSize: string;
  stepSize: string;
}

export function validateCreateMarketBody(
  rawBody: unknown,
): ValidationResult<ValidatedCreateMarket> {
  if (!isObjectRecord(rawBody)) {
    return { ok: false, status: 400, message: "Invalid request body" };
  }

  const {
    symbol,
    slug,
    imgUrl,
    tickSize = "0.1",
    stepSize = "0.001",
    baseToken,
  } = rawBody;

  if (
    typeof symbol !== "string" ||
    symbol.trim() === "" ||
    typeof slug !== "string" ||
    slug.trim() === "" ||
    typeof baseToken !== "string" ||
    baseToken.trim() === ""
  ) {
    return {
      ok: false,
      status: 400,
      message: "symbol, slug, and baseToken are required",
    };
  }

  if (imgUrl !== undefined && imgUrl !== null && typeof imgUrl !== "string") {
    return { ok: false, status: 400, message: "Invalid imgUrl" };
  }

  const normalizedToken = baseToken.trim().toUpperCase();
  if (!(SUPPORTED_BASE_TOKEN as readonly string[]).includes(normalizedToken)) {
    return { ok: false, status: 400, message: "Unsupported base token" };
  }

  const tickSizeStr = parsePositiveScalar(tickSize);
  const stepSizeStr = parsePositiveScalar(stepSize);
  if (!tickSizeStr || !stepSizeStr) {
    return {
      ok: false,
      status: 400,
      message: "tickSize and stepSize must be positive numbers",
    };
  }

  const normalizedImgUrl = typeof imgUrl === "string" ? imgUrl.trim() : "";

  return {
    ok: true,
    data: {
      symbol: symbol.trim(),
      slug: slug.trim(),
      baseToken: normalizedToken as BaseToken,
      imgUrl: normalizedImgUrl || undefined,
      tickSize: tickSizeStr,
      stepSize: stepSizeStr,
    },
  };
}

// dispatches an engine command and handles standard rejection mapping while keeping route contracts intact
export async function dispatchLoopback(
  res: Response,
  command: toEngine,
  options?: {
    defaultRejectionMessage?: string;
    mapRejectionStatus?: (error: string) => number;
    includeResultOnReject?: boolean;
  },
): Promise<{ ok: true; data: EngineLoopbackSuccess } | { ok: false }> {
  const reply = await loopback(command);
  if (isLoopbackRejected(reply)) {
    const message =
      reply.error ||
      options?.defaultRejectionMessage ||
      "Request rejected by engine";
    const status = options?.mapRejectionStatus
      ? options.mapRejectionStatus(reply.error)
      : 400;

    if (options?.includeResultOnReject) {
      res.status(status).json({ message, result: reply });
    } else {
      sendError(res, status, message);
    }
    return { ok: false };
  }
  return { ok: true, data: reply };
}
