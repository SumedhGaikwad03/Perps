import type { UserOpenOrderSnapshot } from "common";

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

export type LiveOpenOrderRecord = Partial<UserOpenOrderSnapshot> &
  Record<string, unknown>;
