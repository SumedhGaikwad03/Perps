import type { DemoUserPurgedPayload } from "./demo";
import type { OrderType, TimeInForce, Tradefill, orderSide } from "./trading";

// Engine -> db-events persistence stream contracts.

export interface TradeExecutedPayload {
  takerOrderId: string;
  takerUserId: string;
  marketId: string;
  fills: Tradefill[];
}

export interface OrderCancelledPayload {
  orderId: string;
  userId: string;
  marketId: string;
  status: "CANCELLED";
}

export interface PositionLiquidatedPayload {
  status: string;
  userId: string;
  marketId: string;
  equity: string;
  mrr: string;
  markPrice?: string;
}

export interface PositionBankruptPayload {
  status?: string;
  marketId: string;
  userId: string;
  side: "LONG" | "SHORT";
  qty: string;
  badDebt: string;
  reason: string;
}

export interface OrderAcceptedPayload {
  orderId: string;
  userId: string;
  marketId: string;
  orderType: OrderType;
  orderSide: orderSide;
  price: string | null;
  qty: string;
  timeInForce: TimeInForce;
  reduceOnly: boolean;
  initialMargin: string;
  lockedMargin: string;
  status?: "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED";
}

export interface WalletTransactionPayload {
  userId: string;
  amountAvail: string;
  amountLocked: string;
}

export interface PositionUpdatePayload {
  userId: string;
  marketId: string;
  size: string;
  entryPrice: string;
  leverage: string | number;
  liquidationPrice: string | null;
}

export interface DbEventPayloadMap {
  TRADE_EXECUTED: TradeExecutedPayload;
  ORDER_CANCELLED: OrderCancelledPayload;
  POSITION_LIQUIDATED: PositionLiquidatedPayload;
  POSITION_BANKRUPT: PositionBankruptPayload;
  ORDER_ACCEPTED: OrderAcceptedPayload;
  POSITION_UPDATED: PositionUpdatePayload;
  WALLET_UPDATE: WalletTransactionPayload;
  DEMO_USER_PURGED: DemoUserPurgedPayload;
}

export type dbEvent = keyof DbEventPayloadMap;

export type DbEventMessage = {
  [k in dbEvent]: {
    eventType: k;
    payload: DbEventPayloadMap[k];
  };
}[dbEvent];
