import type { toEngine } from "common";
import Decimal from "decimal.js";
import type { EngineAckClient } from "../types";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import {
  adjustBalance,
  getOrderBook,
  getOrCreateBalance,
  getPositionByUserMarket,
} from "../state";
import { rejectAndAck } from "../streams/replies";
import { executeMatchingFunction } from "../matching-engine";
import {
  validateOrderParams,
  validateReduceOnlyOrder,
  calculateRequiredMargin,
} from "./order-validation";

// Re-export dedicated services so callers can access all operations seamlessly
export { handleCreateMarket } from "./market.service";
export { handleOnRamp, handleOffRamp } from "./collateral.service";
export { handleExitPosition, executeReverseCloseOrder } from "./exit-position.service";
export * from "./order-validation";

export async function handleCreateOrder(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  // this end point could be an sell order or an buy order anything can happen here
  // destructuring the requied payload here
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
  // we extact order book from the market

  if (!book) {
    await rejectAndAck(clientRead, streamEntryId, loopbackId, "MARKET_NOT_FOUND_BRO");
    return;
  }

  // we here extract the user balnce and all other things that are required to destructured
  const userBalance = getOrCreateBalance(userId);
  const dQty = safeDecimal(qty);
  // here we infer what type of price does the user wants as its a limit price or market price
  // in market price we dont pass the price , that falls back to the last trader price 
  const dPrice = price ? safeDecimal(price) : safeDecimal(book.lastTradedPrice);

  const dLeverage = command.leverage ? safeDecimal(leverage) : new Decimal(1);

  // checks if the user has given a vaild price and quantity
  const paramValidation = validateOrderParams(
    command,
    book,
    dQty,
    dPrice,
    dLeverage,
  );

  if (!paramValidation.isValid) {
    await rejectAndAck(
      clientRead,
      streamEntryId,
      loopbackId,
      paramValidation.error,
      paramValidation.data ?? "",
    );
    return;
  }

  // dQty, dLeverage, and dEffectivePrice are valid after paramValidation passes
  const dValidatedQty = dQty!;
  const dValidatedPrice = dPrice ?? new Decimal(0);
  const dValidatedLeverage = dLeverage!;

  // check if the user needs extra margin to open an trade as is he squaring down on the current postion or opening a new posistion

  // lets now check the posotion before calculating reduce onlu for the user as if the user actually has an open posotion to that would
  //balance the squaring off the posotions

  // this snippet will give off any position that the user has in the current market,
  // this is used to check for the case of the reduce only variable
  const position = getPositionByUserMarket(userId, marketId);

  const dCurrentQty = toDecimalOrZero(position?.qty);

  // this check if the user has passes the reduce only command that means that the user
  // has a position that he could leverage it against
  // the current opening positions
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

  // as the user only requires margin when the is expanind the current position
  // or creating a new position not closing the old one
  const dReqMargin = calculateRequiredMargin(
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

  // gate debug logs behind env flag so bot order bursts dont choke stdout bro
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
  // Lock required margin before matching; DB sync happens in remainder.ts so externalDbEvents keeps flush ownership.
  adjustBalance(userId, {
    availDelta: dReqMargin.neg(),
    lockedDelta: dReqMargin,
  });

  await executeMatchingFunction(command, loopbackId);

  // the balances are lockend now

  // now the balacnece has been locked for the user , we now have to make the matching engine / work the matching engine

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
  return;
}
