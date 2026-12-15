import type { OrderType, TimeInForce, orderSide } from "./index";

// Canonical WebSocket + Redis Pub/Sub & Snapshot contract shared across engine, ws, backend, web, and bots.

export const MARKET_FEED_PREFIXES = ["depth", "trades", "markPrice"] as const;
export type MarketFeedPrefix = (typeof MARKET_FEED_PREFIXES)[number];

export type DepthChannel = `depth:${string}`;
export type TradesChannel = `trades:${string}`;
export type MarkPriceChannel = `markPrice:${string}`;
export type MarketChannel = DepthChannel | TradesChannel | MarkPriceChannel;

export const MARKET_PUBSUB_PATTERNS: string[] = [
  "pub:depth:*",
  "pub:trades:*",
  "pub:markPrice:*",
];

export const USER_PUBSUB_PATTERN = "pub:user:*" as const;
export const REDIS_HASH_DATA_FIELD = "data" as const;

export const wsChannels = {
  depth: (target: string): DepthChannel => `depth:${target}`,
  trades: (target: string): TradesChannel => `trades:${target}`,
  markPrice: (target: string): MarkPriceChannel => `markPrice:${target}`,
} as const;

export const redisPubChannels = {
  depth: (target: string): `pub:depth:${string}` => `pub:depth:${target}`,
  trades: (target: string): `pub:trades:${string}` => `pub:trades:${target}`,
  markPrice: (target: string): `pub:markPrice:${string}` => `pub:markPrice:${target}`,
  user: (userId: string): `pub:user:${string}` => `pub:user:${userId}`,
  backend: (instanceId: string): `pub:backend:${string}` => `pub:backend:${instanceId}`,
  toWsChannel: (redisChannel: string): string => redisChannel.replace(/^pub:/, ""),
  toUserId: (redisChannel: string): string => redisChannel.replace(/^pub:user:/, ""),
} as const;

export const redisHashKeys = {
  marketDepth: (target: string): `market:${string}:depth` => `market:${target}:depth`,
  marketMarkPrice: (target: string): `market:${string}:markPrice` => `market:${target}:markPrice`,
  marketMarkPrices: "market:markPrices" as const,
  userBalances: (userId: string): `user:${string}:balances` => `user:${userId}:balances`,
  userPositions: (userId: string): `user:${string}:positions` => `user:${userId}:positions`,
  userOpenOrders: (userId: string): `user:${string}:open_orders` => `user:${userId}:open_orders`,
} as const;

// Client -> Server WebSocket messages
export type WsClientMessage =
  | { action: "ping" }
  | { action: "auth"; token: string }
  | { action: "subscribe"; channels: string[] }
  | { action: "unsubscribe"; channels: string[] };

// Server -> Client control messages
export type WsControlMessage =
  | { type: "connected"; id: string }
  | { type: "authenticated"; userId: string }
  | { type: "subscribed"; channels: string[] }
  | { type: "unsubscribe"; channels: string[] }
  | { type: "pong" }
  | { type: "error"; message: string };

// Market feed payloads
export type OrderbookLevelTuple = [price: string, qty: string];

export interface DepthSnapshotPayload {
  marketId: string;
  symbol: string;
  lastTradedPrice: string;
  markPrice: string;
  fundingRate: string;
  bids: OrderbookLevelTuple[];
  asks: OrderbookLevelTuple[];
  timestamp: number;
}

export interface TradeTapeFill {
  price: string;
  qty: string;
  makerOrderId: string;
  makerUserId: string;
  makerUserLeverage: string;
  makerMarginToRealase: string;
  makerFee?: string;
  takerFee?: string;
  takerOrderId?: string;
  takerSide?: orderSide;
}

export interface TradeTapePayload {
  marketId: string;
  symbol: string;
  fills: TradeTapeFill[];
  timestamp: number;
}

export interface MarkPricePayload {
  markPrice: string;
  symbol?: string;
  baseToken?: string;
  marketId?: string;
  timestamp?: number;
}

// Private user event payloads (published to pub:user:<userId> or pushed via sendUserSnapshot)
export interface UserBalanceSnapshot {
  available_bal: string;
  locked_bal: string;
}

export interface UserPositionSnapshot {
  userId: string;
  marketId: string;
  symbol?: string;
  baseToken: string;
  side: "LONG" | "SHORT";
  qty: string;
  entryPrice: string;
  margin: string;
  leverage: string;
  liquidationPrice?: string | null;
}

export interface UserOpenOrderSnapshot {
  orderId: string;
  userId: string;
  marketId: string;
  symbol?: string;
  orderType: OrderType;
  orderSide?: orderSide;
  side?: orderSide;
  price: string | null;
  qty: string;
  filledQty: string;
  status: string;
  timeInForce?: TimeInForce;
  reduceOnly: boolean;
  initialMargin?: string;
  lockedMargin?: string;
  createdAt?: string | number;
}

export interface UserOrderUpdatePayload {
  eventType: "ORDER_UPDATE";
  orderId: string;
  status: "FILLED" | "PARTIALLY_FILLED" | "OPEN" | "CANCELLED";
  executeQty: string;
  remaningQty: string;
}

export interface UserOrderCancelledPayload {
  eventType: "ORDER_CANCELLED";
  orderId: string;
  marketId: string;
  status: "CANCELLED";
}

export interface UserSnapshotPayload {
  eventType: "USER_SNAPSHOT";
  balances: UserBalanceSnapshot;
  positions: UserPositionSnapshot[];
  openOrders: UserOpenOrderSnapshot[];
}

export interface UserWalletUpdateWsPayload {
  eventType: "WALLET_UPDATE";
  amountAvail?: string;
  amountLocked?: string;
  available_bal?: string;
  locked_bal?: string;
}

export type WsUserEventPayload =
  | UserOrderUpdatePayload
  | UserOrderCancelledPayload
  | UserSnapshotPayload
  | UserWalletUpdateWsPayload;

// Outbound Server -> Client envelopes
export type WsMarketMessage =
  | { channel: DepthChannel; data: DepthSnapshotPayload }
  | { channel: TradesChannel; data: TradeTapePayload }
  | { channel: MarkPriceChannel; data: MarkPricePayload };

export interface WsUserMessage {
  channel: string;
  data: WsUserEventPayload;
}

export type WsServerMessage = WsControlMessage | WsMarketMessage | WsUserMessage;

export function isControlMessage(msg: WsServerMessage): msg is WsControlMessage {
  return "type" in msg;
}

export function isUserEventData(data: unknown): data is WsUserEventPayload {
  return (
    typeof data === "object" &&
    data !== null &&
    "eventType" in data &&
    typeof (data as { eventType: unknown }).eventType === "string"
  );
}

export function isDepthMessage(
  msg: WsServerMessage,
): msg is { channel: DepthChannel; data: DepthSnapshotPayload } {
  return "channel" in msg && msg.channel.startsWith("depth:") && !isUserEventData(msg.data);
}

export function isTradesMessage(
  msg: WsServerMessage,
): msg is { channel: TradesChannel; data: TradeTapePayload } {
  return "channel" in msg && msg.channel.startsWith("trades:") && !isUserEventData(msg.data);
}

export function isMarkPriceMessage(
  msg: WsServerMessage,
): msg is { channel: MarkPriceChannel; data: MarkPricePayload } {
  return "channel" in msg && msg.channel.startsWith("markPrice:") && !isUserEventData(msg.data);
}

export function isUserMessage(msg: WsServerMessage): msg is WsUserMessage {
  return "channel" in msg && isUserEventData(msg.data);
}
