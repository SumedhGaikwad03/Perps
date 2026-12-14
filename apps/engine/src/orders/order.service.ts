import type { toEngine } from "common";
import Decimal from "decimal.js";
import type { EngineAckClient } from "../types";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import {
  getOrderBook,
  getOrCreateBalance,
  setBalance,
  getPositionByUserMarket,
} from "../state";
import { publisher } from "../streams/publisher";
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
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: "",
      error: "MARKET_NOT_FOUND_BRO",
    });

    // to avoid reprocessing or publishing this entry here

    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: paramValidation.data ?? "",
      error: paramValidation.error,
    });

    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: reduceOnlyValidation.data ?? "",
      error: reduceOnlyValidation.error,
    });

    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: "",
      error: "INVAILD_AVAILABLE_BAL_BROO",
    });
    // this file ack the fact that the engine has admited that this request is acknowldge
    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
  // we reduce the margin here form the available balances
  setBalance(userId, {
    available_bal: dAvailBalance.minus(dReqMargin).toString(),
    locked_bal: toDecimalOrZero(userBalance.locked_bal).plus(dReqMargin).toString(),
  });

  await executeMatchingFunction(command, loopbackId);

  // the balances are lockend now

  // now the balacnece has been locked for the user , we now have to make the matching engine / work the matching engine

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
  return;
}
