import type { DbEventMessage, UserOpenOrderSnapshot } from "common";

export interface EngineAckClient {
  xAck: (key: string, group: string, id: string) => Promise<unknown>;
}

export interface EngineStreamEntryRecord {
  id: string;
  message: Record<string, string>;
}

export interface EngineStreamClient extends EngineAckClient {
  xReadGroup: (
    group: string,
    consumer: string,
    streams: Array<{ key: string; id: string }>,
    options?: { BLOCK?: number; COUNT?: number },
  ) => Promise<Array<{ name: string; messages: EngineStreamEntryRecord[] }> | null>;
  xGroupCreate: (
    key: string,
    group: string,
    id: string,
    options?: { MKSTREAM?: boolean },
  ) => Promise<unknown>;
  xRange: (
    key: string,
    start: string,
    end: string,
  ) => Promise<EngineStreamEntryRecord[] | null>;
  xInfoGroups?: (
    key: string,
  ) => Promise<Array<{ name: string; "last-delivered-id": string }>>;
  xPending?: (
    key: string,
    group: string,
  ) => Promise<{
    pending: number;
    firstId: string | null;
    lastId: string | null;
  }>;
}

export interface EngineSnapshotClient {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<unknown>;
  xTrim: (
    key: string,
    strategy: "MINID" | "MAXLEN",
    threshold: string | number,
  ) => Promise<unknown>;
}

export type MirroredOpenOrder = UserOpenOrderSnapshot;

export type MirroredOpenOrderInput = Omit<
  MirroredOpenOrder,
  "filledQty" | "status"
> & {
  filledQty?: string;
  status?: string;
};

export type DbEventEntry = DbEventMessage;

export interface UserBalance {
  available_bal: string;
  locked_bal: string;
}

export type OpenOrder = {
  userId: string;
  originalOrderId: string;
  filledQty: string;
  lockedMargin: string;
  reduceOnly: boolean;
  qty: string;
  leverage: string;
};

export type PriceLevel = {
  totalQty: string;
  orders: OpenOrder[];
};

export interface OrderBook {
  bids: Map<string, PriceLevel>;
  asks: Map<string, PriceLevel>;
  // cached sorted price keys (bids desc, asks asc) maintained on level insert/delete
  sortedBids?: string[];
  sortedAsks?: string[];
  lastTradedPrice: string;
  marketId: string;
  baseToken: string;
  symbol: string;
  tickSize: string;
  stepSize: string;
}

export interface Position {
  userId: string;
  marketId: string;
  side: "LONG" | "SHORT";
  qty: string;
  baseToken: string;
  entryPrice: string;
  margin: string;
  leverage: string;
  liquidationPrice?: string | null;
}
