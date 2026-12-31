import { safeDecimal } from "common/decimal";
import {
  MAX_LEVERAGE,
  type OrderType,
  type TimeInForce,
  type orderSide,
} from "common/trading";
import {
  type ValidationResult,
  fail,
  isObjectRecord,
  ok,
  parsePositiveScalar,
  parseRecordBody,
  parseRequiredString,
} from "../validation";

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

function resolveOrderPrice(
  orderType: OrderType,
  rawPrice: unknown,
): ValidationResult<string | undefined> {
  if (orderType === "MARKET" && isMissingOrZeroScalar(rawPrice)) {
    return ok(undefined);
  }
  const parsed = parsePositiveScalar(rawPrice);
  return parsed ? ok(parsed) : fail("Invalid price");
}

export function validateCreateOrderBody(
  rawBody: unknown,
): ValidationResult<ValidatedCreateOrder> {
  const body = parseRecordBody(rawBody);
  if (!body.ok) return body;

  const {
    qty,
    side,
    leverage = 1,
    orderType,
    timeInForce = "GTC",
    reduceOnly = false,
    price,
  } = body.data;

  const marketId = parseRequiredString(body.data.marketId);
  if (!marketId) return fail("Invalid marketId");
  if (side !== "BID" && side !== "ASK") return fail("Invalid order side");
  if (orderType !== "LIMIT" && orderType !== "MARKET") {
    return fail("Invalid orderType");
  }
  if (timeInForce !== "GTC" && timeInForce !== "FOK" && timeInForce !== "IOC") {
    return fail("Invalid timeInForce");
  }
  if (
    body.data.reduceOnly !== undefined &&
    typeof body.data.reduceOnly !== "boolean"
  ) {
    return fail("Invalid reduceOnly type");
  }

  const qtyStr = parsePositiveScalar(qty);
  if (!qtyStr) return fail("Invalid quantity");

  const leverageStr = parsePositiveScalar(leverage);
  if (!leverageStr) return fail("Invalid leverage");
  const leverageDecimal = safeDecimal(leverageStr);
  if (!leverageDecimal || leverageDecimal.gt(MAX_LEVERAGE)) {
    return fail(`Leverage cannot exceed ${MAX_LEVERAGE}x`);
  }

  const priceRes = resolveOrderPrice(orderType, price);
  if (!priceRes.ok) return priceRes;

  return ok({
    marketId,
    qty: qtyStr,
    side,
    leverage: leverageStr,
    orderType,
    price: priceRes.data,
    timeInForce,
    reduceOnly: Boolean(reduceOnly),
  });
}

export function validateCancelOrderInput(
  rawParams: unknown,
  rawBody: unknown,
): ValidationResult<{ orderId: string; marketId: string; side: orderSide }> {
  const params = isObjectRecord(rawParams) ? rawParams : {};
  const body = isObjectRecord(rawBody) ? rawBody : {};

  const orderId = parseRequiredString(params.orderId);
  const marketId = parseRequiredString(body.marketId);
  // Keep 404 when orderId or marketId is missing to match existing API contract.
  if (!orderId || !marketId) {
    return fail("marketId and orderId are required", 404);
  }

  const { side } = body;
  if (side !== "BID" && side !== "ASK") return fail("Invalid order side");

  return ok({ orderId, marketId, side });
}

export function validateExitPositionBody(
  rawBody: unknown,
): ValidationResult<{ marketId: string; qty: string }> {
  const body = parseRecordBody(rawBody);
  if (!body.ok) return body;

  const marketId = parseRequiredString(body.data.marketId);
  if (!marketId) return fail("marketId is required");

  const qtyStr = parsePositiveScalar(body.data.qty);
  if (!qtyStr) return fail("Invalid quantity");

  return ok({ marketId, qty: qtyStr });
}
