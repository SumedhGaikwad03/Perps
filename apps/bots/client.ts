// this is a file that has all outgoig order requests that are used by the bots here 

import axios, { type AxiosInstance } from "axios";

import { API_BASE_URL } from "./config";

export interface BotMarket {
  id: string;
  symbol: string;
  baseToken: string;
  tickSize?: string;
  stepSize?: string;
}

export interface BotOpenOrder {
  orderId: string;
  marketId: string;
  side: "BID" | "ASK";
  price: string;
  qty: string;
  status?: string;
}

export interface BotPosition {
  marketId: string;
  qty: string;
}

export interface BotLiveState {
  balances?: {
    available_bal?: string;
    locked_bal?: string;
  };
  postions?: BotPosition[];
  positions?: BotPosition[];
  openOrders?: BotOpenOrder[];
} 

export class ExchangeClient {

    constructor(public token : string , public userId : string){

        this.api = axios.create({
           baseURL : API_BASE_URL,
           headers : {
           "Content-Type": "application/json",
           Authorization : `Bearer ${token}`,
           token : token,
           },
           timeout : 8000,

        });
    }
    // here we define an ontance of this api here right , 
    // as an axios instant here  
    public api : AxiosInstance; 

      async placeOrder(params: {
    marketId: string;
    side: "BID" | "ASK";
    orderType: "LIMIT" | "MARKET";
    price?: string;
    qty: string;
    leverage?: string;
    reduceOnly?: boolean;
    timeInForce?: "GTC" | "IOC" | "FOK";
  }) {
    return this.api.post("/order", {
      ...params,
      leverage: params.leverage || "10",
      timeInForce: params.timeInForce || "GTC",
      reduceOnly: params.reduceOnly || false,
    });
  } 

  async cancelOrder(orderId: string, marketId: string, side: "BID" | "ASK") {
    return this.api.delete(`/order/${orderId}`, {
      data: { marketId, side },
    });
  }
  async getOpenOrders(): Promise<BotOpenOrder[]> {
    const res = await this.api.get("/openOrders");
    return res.data?.data || [];
  }

  async getLiveState(): Promise<BotLiveState | undefined> {
    const res = await this.api.get("/user/live");
    return res.data?.data;
  }

  async onRamp(amount: number) {
    return this.api.post("/onRamp", { amount });
  }

  async exitPosition(marketId: string, qty: string) {
    return this.api.post("/exitPosition", { marketId, qty });
  }


}

