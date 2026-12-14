import type * as Payloads from "common";
import type { EventHandlerMap } from "../types";
import { handleMarketCreated } from "./markets";
import { handleOrderAccepted, handleOrderCancelled } from "./orders";
import {
  handlePositionBankrupt,
  handlePositionLiquidated,
  handlePositionUpdated,
} from "./positions";
import { handleTradeExecuted } from "./trades";
import { handleWalletUpdate } from "./wallet";

export const eventHandlers: EventHandlerMap = {
  TRADE_EXECUTED: handleTradeExecuted,
  ORDER_CANCELLED: handleOrderCancelled,
  POSITION_LIQUIDATED: handlePositionLiquidated,
  POSITION_UPDATED: handlePositionUpdated,
  POSITION_BANKRUPT: handlePositionBankrupt,
  MARKET_CREATED: handleMarketCreated,
  ORDER_ACCEPTED: handleOrderAccepted,
  WALLET_UPDATE: handleWalletUpdate,
};

export function isDbEventType(eventType: string): eventType is Payloads.dbEvent {
  return eventType in eventHandlers;
}

export async function processEvent<K extends Payloads.dbEvent>(
  eventType: K,
  payload: Payloads.DbEventPayloadMap[K],
): Promise<void> {
  await eventHandlers[eventType](payload);
}

export { handlePositionUpdated, handleWalletUpdate };
