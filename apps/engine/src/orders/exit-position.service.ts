import { Decimal, safeDecimal, type toEngine } from "common";
import { executeMatchingFunction } from "../matching-engine/matching";
import { getOrderBook } from "../state/orderbooks";
import { getPosition } from "../state/positions";
import { ackStreamEntry, rejectAndAck } from "../streams/replies";
import type { DbEventEntry, EngineAckClient } from "../types";

export async function executeReverseCloseOrder(params: {
  userId: string;
  marketId: string;
  orderId?: string;
  qty?: string;
  limitPrice?: string;
  loopbackId?: string;
  streamEntryId?: string;
  dbEvents?: DbEventEntry[];
  isInternalRiskClose?: boolean;
}): Promise<{ executed: boolean; error?: string }> {
  const {
    userId,
    marketId,
    qty,
    limitPrice,
    loopbackId = "",
    dbEvents,
    isInternalRiskClose = false,
  } = params;

  const book = getOrderBook(marketId);
  if (!book) {
    return { executed: false, error: "THE_BOOK_DOES_NOT_EXIST_BROTHER" };
  }

  const posKey = `${userId}:${marketId}`;
  const position = getPosition(posKey);
  const currentPositionQty = safeDecimal(position?.qty);

  if (!position || !currentPositionQty || currentPositionQty.lte(0)) {
    return {
      executed: false,
      error: "YOUR_POSITION_IN_MARKET_NOT_FOUND_BRO",
    };
  }

  const requestedQty = qty ? safeDecimal(qty) : currentPositionQty;
  if (!requestedQty || requestedQty.lte(0)) {
    return { executed: false, error: "INVALID_EXIT_QTY_BRO" };
  }

  const exitSide = position.side === "LONG" ? "ASK" : "BID";
  const exitQty = Decimal.min(requestedQty, currentPositionQty);

  const syntheticOrder: Extract<toEngine, { messageType: "CREATE_ORDER" }> = {
    messageType: "CREATE_ORDER",
    orderId: params.orderId || Bun.randomUUIDv7(),
    marketId,
    userId,
    side: exitSide,
    qty: exitQty.toString(),
    price: limitPrice,
    leverage: position.leverage || "1",
    reduceOnly: true,
    timeInForce: "IOC",
    orderType: limitPrice ? "LIMIT" : "MARKET",
  };

  await executeMatchingFunction(
    syntheticOrder,
    loopbackId,
    dbEvents,
    new Decimal(0),
    isInternalRiskClose,
  );

  return { executed: true };
}

export async function handleExitPosition(
  command: Extract<toEngine, { messageType: "EXIT_POSITION" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const { userId, marketId, orderId, qty } = command;

  const result = await executeReverseCloseOrder({
    userId,
    marketId,
    orderId,
    qty,
    loopbackId,
    streamEntryId,
  });

  if (!result.executed) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      result.error || "EXIT_POSITION_FAILED_BRO",
    );
    return;
  }

  await ackStreamEntry(clientRead, streamEntryId);
}
