export type EngineLoopbackSuccess = Record<string, unknown> | string | null;

export interface EngineLoopbackRejected {
  status: "REJECTED";
  error: string;
}

export type EngineLoopbackReply = EngineLoopbackSuccess | EngineLoopbackRejected;

export interface MarketLiveSnapshot {
  lastTradedPrice: string;
  markPrice: string;
  fundingRate: string;
}

export interface LiveOpenOrderRecord {
  status?: string;
  qty?: string;
  filledQty?: string;
  [key: string]: unknown;
}
