import type { OrderbookLevelTuple } from "common/ws";

export type CandleInterval = "1m" | "5m" | "15m" | "1h" | "4h" | "1D";

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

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
  baseToken: "BTC" | "SOL" | "ETH";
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

export interface OrderbookData {
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  lastTradedPrice?: string;
  fundingRate?: string;
  timestamp?: number;
}

export interface TradeFill {
  price: string;
  qty: string;
  timestamp: number;
  side: "BUY" | "SELL";
  makerOrderId?: string;
  takerOrderId?: string;
}

export interface Position {
  userId?: string;
  marketId: string;
  symbol?: string;
  baseToken?: string;
  side: "LONG" | "SHORT";
  qty: string;
  entryPrice: string;
  margin: string;
  leverage: string;
  liquidationPrice?: string | null;
  unrealizedPnl?: number;
  roe?: number;
}

export interface OpenOrder {
  orderId: string;
  marketId: string;
  symbol?: string;
  side: "BID" | "ASK";
  price: string;
  qty: string;
  filledQty: string;
  status: string;
  orderType?: "LIMIT" | "MARKET";
  timeInForce?: "GTC" | "IOC" | "FOK";
  reduceOnly?: boolean;
  lockedMargin?: string;
  leverage?: string;
  createdAt?: string | number;
}

export interface UserTradeHistoryItem {
  id: string;
  marketId: string;
  symbol: string;
  baseToken: string;
  side: "BID" | "ASK";
  role: "MAKER" | "TAKER";
  orderType: "LIMIT" | "MARKET";
  price: string;
  qty: string;
  fee: string;
  createdAt: string;
}

export interface UserWallet {
  amountAvail: string;
  amountLocked: string;
}

// keep ui maintenance margin ratio matched with engine DefaultMrr (2.5%) bro
export const DEFAULT_MMR = 0.025;

export interface UserProfile {
  id: string;
  username: string;
  token: string;
}
