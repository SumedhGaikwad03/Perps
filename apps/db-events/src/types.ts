import type * as Payloads from "common/db-events";
import type { Prisma } from "db";

export type StructuralEventType = Exclude<
  Payloads.dbEvent,
  "WALLET_UPDATE" | "POSITION_UPDATED"
>;

export type EventHandlerMap = {
  [K in Payloads.dbEvent]: (
    tx: Prisma.TransactionClient,
    payload: Payloads.DbEventPayloadMap[K],
  ) => Promise<void>;
};

export interface StreamMessageEntry {
  id: string;
  message: Record<string, string>;
}

export interface CoalescedEntry<T> {
  id: string;
  supersededIds: string[];
  payload: T;
}

export type ParsedBatchEntry = {
  [K in Payloads.dbEvent]: {
    id: string;
    eventType: K;
    payload: Payloads.DbEventPayloadMap[K];
  };
}[Payloads.dbEvent];

export type StructuralBatchItem = {
  [K in StructuralEventType]: {
    id: string;
    supersededIds: string[];
    eventType: K;
    payload: Payloads.DbEventPayloadMap[K];
  };
}[StructuralEventType];

export interface CoalescedBatchPlan {
  structuralEvents: StructuralBatchItem[];
  walletLatest: Map<string, CoalescedEntry<Payloads.WalletTransactionPayload>>;
  positionLatest: Map<string, CoalescedEntry<Payloads.PositionUpdatePayload>>;
  malformedIds: string[];
  validEntries: ParsedBatchEntry[];
}

export interface BatchProcessResult {
  ackIds: string[];
  hadFailure: boolean;
}

export interface DbTxRunner {
  $transaction<T>(
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>;
}
