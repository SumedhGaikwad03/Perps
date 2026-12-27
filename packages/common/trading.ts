// Core trading invariants, order enums, and shared trade fill primitives.

// Own internal reserve account id shared across backend and engine.
export const INSURANCE_FUND_USER_ID = "exchange_insurance_fund" as const;

// 20x leverage = 5% initial margin, staying 2x above DefaultMrr (2.5%) so new positions cannot open underwater.
export const MAX_LEVERAGE = 20 as const;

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
