import { safeDecimal, type toEngine } from "common";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import {
  hasOrderBook,
  isBaseTokenSupported,
  setOrderBook,
} from "../state/orderbooks";
import { getMarkPrice } from "../state/prices";
import { rejectAndAck, replyAndAck } from "../streams/replies";
import type { EngineAckClient, OrderBook, PriceLevel } from "../types";

export async function handleCreateMarket(
  command: Extract<toEngine, { messageType: "CREATE_MARKET" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const { symbol, tickSize, stepSize, marketId, baseToken } = command;

  if (hasOrderBook(marketId)) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "MARKET_ALREADY_EXISTS",
    );
    return;
  }

  const normalizedBaseToken = baseToken?.toUpperCase();
  if (!normalizedBaseToken || !isBaseTokenSupported(normalizedBaseToken)) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "BASE_TOKEN_DOES_NOT_SUPPORTED",
    );
    return;
  }

  const tickSizeDecimal = safeDecimal(tickSize);
  const stepSizeDecimal = safeDecimal(stepSize);
  if (
    !stepSizeDecimal ||
    !tickSizeDecimal ||
    tickSizeDecimal.lte(0) ||
    stepSizeDecimal.lte(0)
  ) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      "THE_TICK_SIZE_IS_INVAILD_BRO",
    );
    return;
  }

  const currentMarkPrice = getMarkPrice(normalizedBaseToken);

  const newBook: OrderBook = {
    marketId,
    symbol,
    lastTradedPrice: currentMarkPrice
      ? (safeDecimal(currentMarkPrice)?.toString() ?? "0")
      : "0",
    tickSize,
    stepSize,
    baseToken: normalizedBaseToken,
    bids: new Map<string, PriceLevel>(),
    asks: new Map<string, PriceLevel>(),
  };

  setOrderBook(marketId, newBook);
  mirrorOrderBookDepth(marketId);

  // backend is the single postgres writer for markets
  await replyAndAck(clientRead, streamEntryId, loopbackId, "SUCCESS", {
    marketId,
    baseToken,
    symbol,
    tickSize,
    stepSize,
    status: "INTIATILISED",
  });
}
