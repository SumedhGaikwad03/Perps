import type Decimal from "decimal.js";
import type { toEngine } from "common";
import type { DbEventEntry, OrderBook } from "../types";

export type CreateOrderCommand = Extract<
  toEngine,
  { messageType: "CREATE_ORDER" }
>;

export type FinalOrderStatus =
  | "FILLED"
  | "PARTIALLY_FILLED"
  | "OPEN"
  | "CANCELLED";

export interface MatchedFill {
  price: string;
  qty: string;
  makerOrderId: string;
  makerUserId: string;
  makerUserLeverage: string;
  makerMarginToRealase: string;
  makerFee?: string;
  takerFee?: string;
}

export interface MatchingRunContext {
  command: CreateOrderCommand;
  book: OrderBook;
  isBid: boolean;
  opposingSide: "BID" | "ASK";
  dQty: Decimal;
  dPrice: Decimal;
  numPrice: number;
  dLeverage: Decimal;
  loopbackId: string;
  externalDbEvents?: DbEventEntry[];
  dbEvents: DbEventEntry[];
  snapshotUsers: Set<string>;
}
