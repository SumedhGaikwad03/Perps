// this is an snapshot file in redis 

import {
  getAllBalances,
  setBalance,
  getAllPositions,
  setPosition,
  getAllOrderBooks,
  setOrderBook,
  mirrorOrderBookDepth,
  MirrorOpenOrder,
} from "../state";
import type {
  EngineSnapshotClient,
  OrderBook,
  PriceLevel,
  Position,
  UserBalance,
} from "../types";
import { flushDirtyBalances } from "../streams/publisher";

export const SNAPSHOT_KEY = "engine:snapshot:latest" ;

export interface EngineSnapShot{
    // this is used for the code that we have , wahat if the code changes 
    // then this snapshot shape also becomes irrevant to us 
    version : number;
    timestamp : number ;
    lastProcessedStreamId : string ;
    // the balances and postions of that is defined int he project 
    balances : [string , UserBalance][];
    positions : [string , Position][];
    orderbooks: {
    marketId: string;
    symbol: string;
    baseToken: string;
    tickSize: string;
    stepSize: string;
    lastTradedPrice: number;
    bids: [string, PriceLevel][];
    asks: [string, PriceLevel][];
  }[];
}

export async function takeEngineSnapShot(
  redisClient: EngineSnapshotClient,
  lastStreamId: string,
): Promise<void> {

    // the performance now has millsion presion here 
    const startTime = performance.now();

    const balances = Array.from(getAllBalances());
    const positions = Array.from(getAllPositions());
    const orderbooks = Array.from(getAllOrderBooks()).map(([marketId , book]) => ({

        marketId : book.marketId ,
        symbol:book.symbol,
       tickSize: book.tickSize,
       stepSize: book.stepSize,
       baseToken : book.baseToken,
       lastTradedPrice: book.lastTradedPrice,
       bids: Array.from(book.bids.entries()),
       asks: Array.from(book.asks.entries()),
  }));

  // this is where we actually save the snap shot 
   const snapshot : EngineSnapShot = {
    version :1 ,
    timestamp : Date.now(),
    lastProcessedStreamId : lastStreamId,
    balances,
    positions,
    orderbooks,
   }; 


   // i am saving this to redis here as a standard key value pair 
   // this is like storing an variable in the redis key that we can simpley pull up when needed 
   await redisClient.set(SNAPSHOT_KEY,JSON.stringify(snapshot));

   // as now the snaphot is being aquired then we can safely trim old messages
   try {
      if(lastStreamId && lastStreamId !== "0-0"){

        await redisClient.xTrim("engine","MINID",lastStreamId);

      }
   } catch (err) {
    console.warn("[Snapshot] Failed to trim processed engine stream entries:", err);
   }

   const elapsed = (performance.now() - startTime).toFixed(2);
   console.log(`[Snapshot] Saved in-memory state in ${elapsed}ms (Bookmaek ID :${lastStreamId})`);
}

// this here restores in memory state from the redis snapshot now 

export async function loadEngineSnapshot(
  redisClient: EngineSnapshotClient,
): Promise<string | null> {
   // tries to fetch the last snapshot form the key 
    const raw = await redisClient.get(SNAPSHOT_KEY);
    if(!raw) return null  ;

    console.log("[Engine Bootstrap] found the latest snapshot now Restoring the state...");
    const startTime = performance.now();
    let snapshot: EngineSnapShot;
    try {
      snapshot = JSON.parse(raw) as EngineSnapShot;
      if (
        !snapshot ||
        !Array.isArray(snapshot.balances) ||
        !Array.isArray(snapshot.positions) ||
        !Array.isArray(snapshot.orderbooks)
      ) {
        console.error("[Engine Bootstrap] Invalid snapshot schema, falling back to DB");
        return null;
      }
    } catch (err) {
      console.error("[Engine Bootstrap] Corrupt snapshot JSON, falling back to DB:", err);
      return null;
    }

     // beloe is the step by step rescontruction of the engine 

     
    // first we restore the balances of the users 
    for(const [userId , bal] of snapshot.balances){
        setBalance(userId,bal);
    }

    // then set positions 
    for(const [posKey , pos] of snapshot.positions){
        setPosition(posKey,pos);
    }

    // then time to restore the orderbook in the engine 
    for(const ob of snapshot.orderbooks){
     // we set the two maps for the orderbook now 
     const bidsMap = new Map<string , PriceLevel>(ob.bids);
     const asksMap = new Map<string, PriceLevel>(ob.asks);

     const book : OrderBook = {

        marketId : ob.marketId,
        symbol : ob.symbol,
        baseToken : ob.baseToken,
        tickSize : ob.tickSize,
        stepSize : ob.stepSize,
        lastTradedPrice : ob.lastTradedPrice,
        bids : bidsMap,
        asks : asksMap,

     };

     setOrderBook(ob.marketId,book);

     // rebuild userOpenOrders RAM index + Redis mirror preserving status, leverage, and reduceOnly
     for (const [sideMap, orderSide] of [
       [bidsMap, "BID"],
       [asksMap, "ASK"],
     ] as const) {
       for (const [price, level] of sideMap) {
         for (const order of level.orders) {
           const filledNum = parseFloat(order.filledQty || "0");
           MirrorOpenOrder({
             orderId: order.originalOrderId,
             userId: order.userId,
             marketId: ob.marketId,
             orderSide,
             orderType: "LIMIT",
             price,
             qty: order.qty,
             filledQty: order.filledQty,
             status: filledNum > 0 ? "PARTIALLY_FILLED" : "OPEN",
             leverage: order.leverage,
             reduceOnly: Boolean(order.reduceOnly),
             lockedMargin: order.lockedMargin,
           });
         }
       }
     }
    // Refresh depth hash in Redis
    mirrorOrderBookDepth(ob.marketId);
  } 

    // flush all restored user balance hashes to Redis in one batch
    await flushDirtyBalances();

    const elapsed = (performance.now() - startTime).toFixed(2);
   
   console.log(`[Engine Bootstrap] Snapshot restored in ${elapsed}ms.`);
    // here we return the last procedd id back to the stream 
   return snapshot.lastProcessedStreamId;
    
}