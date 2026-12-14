import type { Response } from "express";
import type { OrderType, TimeInForce, orderSide } from "common";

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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveScalar(value: unknown, field: string): string | null {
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
  const num = Number(str);
  if (!Number.isFinite(num) || Number.isNaN(num) || num <= 0) {
    return null;
  }
  return typeof value === "string" ? value : str;
}

function isMissingOrZeroScalar(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === "0";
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

  if (rawBody.reduceOnly !== undefined && typeof rawBody.reduceOnly !== "boolean") {
    return { ok: false, status: 400, message: "Invalid reduceOnly type" };
  }

  const qtyStr = parsePositiveScalar(qty, "qty");
  if (!qtyStr) {
    return { ok: false, status: 400, message: "Invalid quantity" };
  }

  const leverageStr = parsePositiveScalar(leverage, "leverage");
  if (!leverageStr) {
    return { ok: false, status: 400, message: "Invalid leverage" };
  }

  let priceStr: string | undefined;
  if (orderType === "LIMIT") {
    const parsedPrice = parsePositiveScalar(price, "price");
    if (!parsedPrice) {
      return { ok: false, status: 400, message: "Invalid price" };
    }
    priceStr = parsedPrice;
  } else if (!isMissingOrZeroScalar(price)) {
    const parsedPrice = parsePositiveScalar(price, "price");
    if (!parsedPrice) {
      return { ok: false, status: 400, message: "Invalid price" };
    }
    priceStr = parsedPrice;
  }

  return {
    ok: true,
    data: {
      marketId,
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

  // Keep 404 when orderId or marketId is missing to match existing API contract.
  if (typeof orderId !== "string" || !orderId.trim() || typeof marketId !== "string" || !marketId.trim()) {
    return { ok: false, status: 404, message: "marketId and orderId are required" };
  }

  if (side !== "BID" && side !== "ASK") {
    return { ok: false, status: 400, message: "Invalid order side" };
  }

  return {
    ok: true,
    data: {
      orderId,
      marketId,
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

  const qtyStr = parsePositiveScalar(qty, "qty");
  if (!qtyStr) {
    return { ok: false, status: 400, message: "Invalid quantity" };
  }

  return {
    ok: true,
    data: {
      marketId,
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

  const amountStr = parsePositiveScalar(rawBody.amount, "amount");
  if (!amountStr) {
    return { ok: false, status: 400, message: invalidMessage };
  }

  return { ok: true, data: { amount: amountStr } };
}
