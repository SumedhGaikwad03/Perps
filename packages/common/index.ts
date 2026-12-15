import Decimal from "decimal.js";

// lets start to make the common types in the engine and the data base for communication

// own internal reserve account id shared across backend and engine
export const INSURANCE_FUND_USER_ID = "exchange_insurance_fund" as const;

export { Decimal };

// Parses numeric input into a finite Decimal, returning null on empty or malformed values.
export function safeDecimal(value: Decimal.Value | null | undefined): Decimal | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  try {
    const parsed = new Decimal(value);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

export function toDecimalOrZero(value: Decimal.Value | null | undefined): Decimal {
  return safeDecimal(value) ?? new Decimal(0);
}

export function clampZero(value: Decimal): Decimal {
  return value.gt(0) ? value : new Decimal(0);
}




export type orderSide = "BID" | "ASK" 
export type TimeInForce = "GTC" | "FOK" | "IOC" 

export type OrderType = "LIMIT" | "MARKET"

// the as const at the end makes this specifically as read only tokens 
// it narrows the type here for the base token 
export const SUPPORTED_BASE_TOKEN = ["BTC","SOL","ETH"] as const; 

// by this logic we can do this as supported base token [0] is an type here 
export type BaseToken = typeof SUPPORTED_BASE_TOKEN[number];


export type toEngine =  {

    messageType :"ON_RAMP",
    userId :string,
    amount : string  // this is the type 

} |{
    // this cancel order is only for the order in the orderbook 
    messageType : "CANCEL_ORDER",
    userId : string ,
    orderId : string , 
    // in a tradition sense we should let the http layer decide what need to be done but here we want high
    // by checking the at what places the order exists and at what places it does not 
    // frequenct trades so we are making sure the number of jumps are limited and minimum
    // that is we would spicfy the order as much as we can here  
     marketId : string ,
     side : string ,
}
|
{
    messageType: "CREATE_MARKET", 

    marketId : string,

    imgUrl? : string,

    slug : string , 

    baseToken : BaseToken, 

    symbol : string ,

    tickSize : string , 

    stepSize : string

}
| 
{ 

    messageType : "CREATE_ORDER"

    userId : string , 

    orderId : string ,

    marketId : string , 

    qty :   string   , 

    price? : string ,

    orderType : OrderType ,

    leverage : string , 


    timeInForce : TimeInForce ,

    side : orderSide ,  

    reduceOnly : boolean , 

    } | {

        // this endpoint is also not in use we can use our existing end point here 
        messageType : "EXIT_POSITION" , 

        marketId : string ,  

        qty  : string ,

        orderId : string ,

        userId : string ,
 

    } |
    
    {
        
        messageType : "OFF_RAMP"

        userId: string ,
        
        amount : string ,
    }


    export interface EngineStreamEntry { 

        loopbackId : string ;
        payload : string ;
    
    }

    export type EngineResponseStatus = "SUCCESS" | "REJECTED" | "ERROR"


    export interface EngineResponsePayload {

        loopbackId : string;
        status : EngineResponseStatus;
        data?: unknown;
        error?:string
    
    } 


export interface Tradefill {

    price : string ;
    qty : string ;
    makerUserId : string ;
    makerOrderId : string ;
    makerUserLeverage : string ;
    makerFee? : string ;
    takerFee? : string ;
} 

export interface TradeExecutedPayload {

    takerOrderId : string ;
    takerUserId : string ; 
    marketId : string ;
    fills : Tradefill[];
}

export interface OrderCancelledPayload {

    orderId : string ;
    userId : string ;
    marketId : string ;
    status : "CANCELLED" ;
}

export interface PositionLiquidatedPayload {

    status : string ;
    userId : string;
    marketId : string;
    equity : string;
    mrr : string ;
    markPrice?: string ;
}

export interface PositionBankruptPayload {

    status : string ;
    marketId : string ;
    userId : string ; 
    side : "LONG" | "SHORT" ;
    qty : string ;
    badDebt : string ;
    reason : string 
} 

export interface OrderResult {

    marketId : string  ,
    orderId : string ,
    status : "FILLED" | "PARTIALLY_FILLED" | "OPEN" | "CANCELLED" ;
    executedQty : string ,
    remainingQty : string ,
    fills : Tradefill[]  // has all the info about the maker and the all the thingd he has 
} 

 // this code exits to prevent the ts form accendently a 
 // differnt event with a differnt type of payload 

 // its specifics the keys and the values specifed to that ts 
 export interface DbEventPayloadMap {

    TRADE_EXECUTED : TradeExecutedPayload,
    ORDER_CANCELLED : OrderCancelledPayload,
    POSITION_LIQUIDATED :PositionLiquidatedPayload,
    POSITION_BANKRUPT : PositionBankruptPayload,
    ORDER_ACCEPTED: OrderAcceptedPayload,
    POSITION_UPDATED : PositionUpdatePayload,
    WALLET_UPDATE : WalletTransactionPayload

 }

 //Behind the scenes, dbEvent becomes:
 //"TRADE_EXECUTED" | "ORDER_CANCELLED" | "POSITION_LIQUIDATED" | 
 // "POSITION_BANKRUPT" | "ORDER_ACCEPTED" | ...

 export type dbEvent = keyof DbEventPayloadMap ;

 export type DbEventMessage ={
    [k in dbEvent]:{
     eventType : k ;
     payload : DbEventPayloadMap[k]
 };

 }[dbEvent];
 // extract only values the suppiled db event  

 // this is narrow typing in ts 


 export interface OrderAcceptedPayload {

    orderId : string ;
    userId : string ;
    marketId : string ;

    orderType : OrderType;
    orderSide : orderSide;

    price : string | null ;
    qty : string ;

    timeInForce : TimeInForce ;
    reduceOnly : boolean ;

    initialMargin : string ;
    lockedMargin : string ;
    status? : "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED" ;
 }

 export interface WalletTransactionPayload {

    userId : string ,
    amountAvail : string , 
    amountLocked : string ,

}

export interface PositionUpdatePayload{

    userId : string,
    marketId : string ,
    size : string ,
    entryPrice : string,
    leverage : number ,
     liquidationPrice : string | null 
}

export interface MatchingResponse { 

    toEngine : toEngine , // this will have the endpoint that will have the all the req 
    


}

// this is used to create an open order in the market 
export interface MirrorOpenOrder {

    orderId : string ,
    userId : string ,
    marketId : string ,
    price : string ,
    qty : string ,
    filledQty : string ,
    orderSide : orderSide,
    orderType : OrderType,
    reduceOnly : boolean,
    symbol?: string,
    side?: orderSide,
    status?: "OPEN" | "PARTIALLY_FILLED" | "FILLED" | "CANCELLED",
    timeInForce?: TimeInForce,
    initialMargin?: string,
    lockedMargin?: string,
    leverage?: string,
    createdAt?: number,

} 






// all the values are now created 

// Shared safe error formatter so services inspect unknown catches uniformly.
export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export * from "./ws-protocol";



