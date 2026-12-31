import type { Decimal, TradeTapeFill, toEngine } from "common";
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

export type MatchedFill = TradeTapeFill;

export interface MatchingRunContext {
  command: CreateOrderCommand;
  book: OrderBook;
  isBid: boolean;
  opposingSide: "BID" | "ASK";
  orderQty: Decimal;
  orderPrice: Decimal;
  leverage: Decimal;
  expectedLockedMargin: Decimal;
  loopbackId: string;
  isInternalRiskClose?: boolean;
  externalDbEvents?: DbEventEntry[];
  dbEvents: DbEventEntry[];
  snapshotUsers: Set<string>;
}
