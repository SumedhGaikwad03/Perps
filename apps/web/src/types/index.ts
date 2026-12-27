import {
  DEFAULT_MMR,
  type BaseToken,
  type CandleBar,
  type CandleInterval,
  type OrderType,
  type TimeInForce,
  type orderSide,
} from "common/trading";
import type {
  DepthSnapshotPayload,
  OrderbookLevelTuple,
  UserOpenOrderSnapshot,
  UserPositionSnapshot,
} from "common/ws";

export { DEFAULT_MMR, type CandleBar, type CandleInterval };

export interface Market {
  id: string;
  symbol: string;
  slug: string;
  baseToken: string;
  tickSize: string;
  stepSize: string;
  imgUrl?: string;
  lastTradedPrice?: string;
  markPrice?: string;
  fundingRate?: string;
  priceChangePercent24h?: string;
  high24h?: string;
  low24h?: string;
  volume24h?: string;
}

export interface CreateMarketInput {
  symbol: string;
  slug: string;
  baseToken: BaseToken;
  imgUrl?: string;
  tickSize?: string;
  stepSize?: string;
}

export interface CreateMarketResponse {
  id: string;
  message: string;
  engineStatus?: unknown;
}

export type OrderbookLevel = OrderbookLevelTuple;

export type OrderbookData = Pick<DepthSnapshotPayload, "bids" | "asks"> &
  Partial<
    Pick<DepthSnapshotPayload, "lastTradedPrice" | "fundingRate" | "timestamp">
  >;

export interface TradeFill {
  price: string;
  qty: string;
  timestamp: number;
  side: "BUY" | "SELL";
  makerOrderId?: string;
  takerOrderId?: string;
}

export type Position = Omit<
  UserPositionSnapshot,
  "userId" | "symbol" | "baseToken"
> &
  Partial<Pick<UserPositionSnapshot, "userId" | "symbol" | "baseToken">> & {
    unrealizedPnl?: number;
    roe?: number;
  };

export type OpenOrder = Omit<
  UserOpenOrderSnapshot,
  "userId" | "side" | "price" | "orderType" | "reduceOnly" | "initialMargin"
> & {
  side: orderSide;
  price: string;
  orderType?: OrderType;
  reduceOnly?: boolean;
  timeInForce?: TimeInForce;
};

export interface UserTradeHistoryItem {
  id: string;
  marketId: string;
  symbol: string;
  baseToken: string;
  side: orderSide;
  role: "MAKER" | "TAKER";
  orderType: OrderType;
  price: string;
  qty: string;
  fee: string;
  createdAt: string;
}

export interface UserWallet {
  amountAvail: string;
  amountLocked: string;
}

export interface UserProfile {
  id: string;
  username: string;
  token: string;
}
