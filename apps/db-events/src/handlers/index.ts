import type * as Payloads from "common/db-events";
import type { Prisma } from "db";
import type { EventHandlerMap } from "../types";
// [DEMO - ISOLATED] Optional demo purge DB handler
import { handleDemoUserPurged } from "./demo";
// [/DEMO]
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
  ORDER_ACCEPTED: handleOrderAccepted,
  WALLET_UPDATE: handleWalletUpdate,
  // [DEMO - ISOLATED] Removes expired demo wallet/position/unfilled orders
  DEMO_USER_PURGED: handleDemoUserPurged,
  // [/DEMO]
};

export async function processEvent<K extends Payloads.dbEvent>(
  tx: Prisma.TransactionClient,
  eventType: K,
  payload: Payloads.DbEventPayloadMap[K],
): Promise<void> {
  await eventHandlers[eventType](tx, payload);
}

export { handlePositionUpdated, handleWalletUpdate };
