// Core trading invariants, order enums, candle timeframes, and shared trade fill primitives.

// Own internal reserve account id shared across backend and engine.
export const INSURANCE_FUND_USER_ID = "exchange_insurance_fund" as const;

// 20x leverage = 5% initial margin, staying 2x above DEFAULT_MMR (2.5%) so new positions cannot open underwater.
export const MAX_LEVERAGE = 20 as const;

// Maintenance margin ratio shared across matching-engine risk sweeps and frontend liquidation UI.
export const DEFAULT_MMR = 0.025 as const;

export const CANDLE_INTERVAL_SECONDS = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1D": 86400,
} as const;

export type CandleInterval = keyof typeof CANDLE_INTERVAL_SECONDS;

export interface CandleBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export type orderSide = "BID" | "ASK";
export type TimeInForce = "GTC" | "FOK" | "IOC";
export type OrderType = "LIMIT" | "MARKET";

export const SUPPORTED_BASE_TOKEN = ["BTC", "SOL", "ETH"] as const;
export type BaseToken = (typeof SUPPORTED_BASE_TOKEN)[number];

export interface Tradefill {
  price: string;
  qty: string;
  makerUserId: string;
  makerOrderId: string;
  makerUserLeverage: string;
  makerFee?: string;
  takerFee?: string;
}
