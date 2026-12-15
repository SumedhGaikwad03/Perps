import { Decimal, safeDecimal, toDecimalOrZero, type toEngine } from "common";
import { ENGINE_GROUP, STREAM_KEY } from "../config";
import { executeMatchingFunction } from "../matching-engine/matching";
import { adjustBalance, getOrCreateBalance } from "../state/balances";
import { canonicalizePrice, getOrderBook } from "../state/orderbooks";
import { getPositionByUserMarket } from "../state/positions";
import { rejectAndAck } from "../streams/replies";
import type { EngineAckClient } from "../types";
import {
  calculateRequiredMargin,
  estimateMarketOrderMargin,
  validateOrderParams,
  validateReduceOnlyOrder,
} from "./order-validation";

export async function handleCreateOrder(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const {
    userId,
    orderId,
    marketId,
    qty,
    price,
    orderType,
    side,
    leverage,
  } = command;

  const book = getOrderBook(marketId);
  if (!book) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "MARKET_NOT_FOUND_BRO",
    );
    return;
  }

  const userBalance = getOrCreateBalance(userId);
  const dQty = safeDecimal(qty);
  const dPrice = price
    ? safeDecimal(price)
    : safeDecimal(book.lastTradedPrice);
  const dLeverage = leverage ? safeDecimal(leverage) : new Decimal(1);

  const paramValidation = validateOrderParams(
    command,
    book,
    dQty,
    dPrice,
    dLeverage,
  );

  if (!paramValidation.isValid || !dQty || !dLeverage) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      paramValidation.isValid ? "INVAILD_PRICE_OR_QTY" : paramValidation.error,
      paramValidation.isValid ? "" : (paramValidation.data ?? ""),
    );
    return;
  }

  const dValidatedQty = dQty;
  const dValidatedPrice = dPrice ?? new Decimal(0);
  const dValidatedLeverage = dLeverage;

  const position = getPositionByUserMarket(userId, marketId);
  const dCurrentQty = toDecimalOrZero(position?.qty);

  const reduceOnlyValidation = validateReduceOnlyOrder(
    command,
    position,
    dCurrentQty,
    dValidatedQty,
    side,
  );

  if (!reduceOnlyValidation.isValid) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      reduceOnlyValidation.error,
      reduceOnlyValidation.data ?? "",
    );
    return;
  }

  const dReqMargin = command.reduceOnly
    ? new Decimal(0)
    : orderType === "MARKET"
      ? estimateMarketOrderMargin(
          book,
          userId,
          side,
          dValidatedQty,
          dValidatedLeverage,
        )
      : calculateRequiredMargin(
          command.reduceOnly,
          dValidatedQty,
          dValidatedPrice,
          dValidatedLeverage,
        );

  const dAvailBalance = toDecimalOrZero(userBalance.available_bal);
  if (dAvailBalance.lt(dReqMargin)) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "INVAILD_AVAILABLE_BAL_BROO",
    );
    return;
  }

  if (process.env.DEBUG_ORDERS) {
    console.log("ORDER DEBUG:", {
      userId,
      orderId,
      marketId,
      qty: dValidatedQty.toString(),
      price: dValidatedPrice.toString(),
      orderType,
      side,
      leverage: dValidatedLeverage.toString(),
      availableBalance: dAvailBalance.toString(),
      requiredMargin: dReqMargin.toString(),
      reduceOnly: command.reduceOnly,
    });
  }

  // canonicalize limit price keys ("100.0" -> "100") so resting levels never fragment
  const canonicalPrice =
    orderType === "LIMIT" && price
      ? (canonicalizePrice(price) ?? price)
      : price;
  const normalizedCommand =
    canonicalPrice !== price ? { ...command, price: canonicalPrice } : command;

  // lock required margin before matching; DB sync happens in remainder.ts
  if (dReqMargin.gt(0)) {
    adjustBalance(userId, {
      availDelta: dReqMargin.neg(),
      lockedDelta: dReqMargin,
    });
  }

  await executeMatchingFunction(
    normalizedCommand,
    loopbackId,
    undefined,
    dReqMargin,
  );

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
}
