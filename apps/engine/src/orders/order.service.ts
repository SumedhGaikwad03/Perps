import { Decimal, safeDecimal, toDecimalOrZero, type toEngine } from "common";
import { executeMatchingFunction } from "../matching-engine/matching";
import { adjustBalance, getOrCreateBalance } from "../state/balances";
import { canonicalizePrice, getOrderBook } from "../state/orderbooks";
import { getPositionByUserMarket } from "../state/positions";
import { ackStreamEntry, rejectAndAck } from "../streams/replies";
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
  const parsedQty = safeDecimal(qty);
  const parsedPrice = price
    ? safeDecimal(price)
    : safeDecimal(book.lastTradedPrice);
  const parsedLeverage = leverage ? safeDecimal(leverage) : new Decimal(1);

  const paramValidation = validateOrderParams(
    command,
    book,
    parsedQty,
    parsedPrice,
    parsedLeverage,
  );

  if (!paramValidation.isValid || !parsedQty || !parsedLeverage) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      paramValidation.isValid ? "INVAILD_PRICE_OR_QTY" : paramValidation.error,
      paramValidation.isValid ? "" : (paramValidation.data ?? ""),
    );
    return;
  }

  const validatedQty = parsedQty;
  const validatedPrice = parsedPrice ?? new Decimal(0);
  const validatedLeverage = parsedLeverage;

  const position = getPositionByUserMarket(userId, marketId);
  const currentPositionQty = toDecimalOrZero(position?.qty);

  const reduceOnlyValidation = validateReduceOnlyOrder(
    command,
    position,
    currentPositionQty,
    validatedQty,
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

  const requiredMargin = command.reduceOnly
    ? new Decimal(0)
    : orderType === "MARKET"
      ? estimateMarketOrderMargin(
          book,
          userId,
          side,
          validatedQty,
          validatedLeverage,
        )
      : calculateRequiredMargin(
          command.reduceOnly,
          validatedQty,
          validatedPrice,
          validatedLeverage,
        );

  const availableBalance = toDecimalOrZero(userBalance.available_bal);
  if (availableBalance.lt(requiredMargin)) {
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
      qty: validatedQty.toString(),
      price: validatedPrice.toString(),
      orderType,
      side,
      leverage: validatedLeverage.toString(),
      availableBalance: availableBalance.toString(),
      requiredMargin: requiredMargin.toString(),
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
  if (requiredMargin.gt(0)) {
    adjustBalance(userId, {
      availDelta: requiredMargin.neg(),
      lockedDelta: requiredMargin,
    });
  }

  await executeMatchingFunction(
    normalizedCommand,
    loopbackId,
    undefined,
    requiredMargin,
  );

  await ackStreamEntry(clientRead, streamEntryId);
}
