import type { PurgeDemoUserCommand } from "./demo";
import type { BaseToken, OrderType, TimeInForce, orderSide } from "./trading";

// Matching engine stream command union & loopback reply contract.
export type toEngine =
  | {
      messageType: "ON_RAMP";
      userId: string;
      amount: string;
    }
  | {
      messageType: "CANCEL_ORDER";
      userId: string;
      orderId: string;
      marketId: string;
      side: orderSide;
    }
  | {
      messageType: "CREATE_MARKET";
      marketId: string;
      imgUrl?: string;
      slug: string;
      baseToken: BaseToken;
      symbol: string;
      tickSize: string;
      stepSize: string;
    }
  | {
      messageType: "CREATE_ORDER";
      userId: string;
      orderId: string;
      marketId: string;
      qty: string;
      price?: string;
      orderType: OrderType;
      leverage: string;
      timeInForce: TimeInForce;
      side: orderSide;
      reduceOnly: boolean;
    }
  | {
      messageType: "EXIT_POSITION";
      marketId: string;
      qty: string;
      orderId: string;
      userId: string;
    }
  | {
      messageType: "OFF_RAMP";
      userId: string;
      amount: string;
    }
  | {
      // Internal Binance mark-price tick routed through the engine stream so liquidations stay deterministic on replay.
      messageType: "MARK_PRICE_UPDATE";
      baseToken: string;
      markPrice: string;
      timestamp: number;
    }
  | {
      // Internal 10s TWAP sample trigger routed through the engine stream.
      messageType: "FUNDING_SAMPLE";
      timestamp: number;
    }
  | {
      // Internal hourly funding settlement trigger routed through the engine stream.
      messageType: "SETTLE_FUNDING";
      timestamp: number;
    }
  | PurgeDemoUserCommand;

export type EngineResponseStatus = "SUCCESS" | "REJECTED";

export interface EngineResponsePayload {
  loopbackId: string;
  status: EngineResponseStatus;
  data?: unknown;
  error?: string;
}
