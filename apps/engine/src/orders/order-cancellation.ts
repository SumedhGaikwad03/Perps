import type { toEngine } from "common";
import type { DbEventEntry, OpenOrder, OrderBook } from "../types";
import { STREAM_KEY, ENGINE_GROUP } from "../config";
import { getOrderBook, getOrCreateBalance, setBalance, mirrorOrderBookDepth, DeleteMirrordOpenOrder } from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";

// shared sync helper to remove one resting order in ram and return its db-events (no redis calls inside bro)
export function cancelOrderInMemory(
  book: OrderBook,
  userId: string,
  marketId: string,
  orderId: string,
  side: "BID" | "ASK",
): { cancelled: boolean; unfilledQty: string; events: DbEventEntry[] } {
  const targetSide = side === "BID" ? book.bids : book.asks;
  const events: DbEventEntry[] = [];

  for (const [priceKey, level] of targetSide.entries()) {
    const idx = level.orders.findIndex(
      (o: OpenOrder) => o.originalOrderId === orderId && o.userId === userId,
    );

    if (idx === -1) continue;

    const foundOrder = level.orders.splice(idx, 1)[0]!;
    const unExecutedQty = parseFloat(foundOrder.qty) - parseFloat(foundOrder.filledQty);

    const userBalance = getOrCreateBalance(userId);
    const remainingMargin = foundOrder.reduceOnly
      ? 0
      : (unExecutedQty * parseFloat(priceKey)) / parseFloat(foundOrder.leverage || "1");

    const marginToUnlock = Math.min(remainingMargin, parseFloat(userBalance?.locked_bal || "0"));
    const newAvailBal = (parseFloat(userBalance.available_bal) + marginToUnlock).toString();
    const newLockedBal = Math.max(0, parseFloat(userBalance.locked_bal) - marginToUnlock).toString();

    setBalance(userId, {
      available_bal: newAvailBal,
      locked_bal: newLockedBal,
    });

    DeleteMirrordOpenOrder(userId, orderId);

    level.totalQty = (parseFloat(level.totalQty) - unExecutedQty).toString();
    if (level.orders.length === 0) {
      targetSide.delete(priceKey);
    }

    events.push(
      {
        eventType: "WALLET_UPDATE",
        payload: {
          userId,
          amountAvail: newAvailBal,
          amountLocked: newLockedBal,
        },
      },
      {
        eventType: "ORDER_CANCELLED",
        payload: {
          orderId,
          userId,
          marketId,
          status: "CANCELLED",
        },
      },
    );

    // notify user websocket directly that this order is cancelled now
    publisher
      .publish(
        `pub:user:${userId}`,
        JSON.stringify({
          eventType: "ORDER_CANCELLED",
          orderId,
          marketId,
          status: "CANCELLED",
        }),
      )
      .catch((err) => console.error("Error publishing order cancellation:", err));

    return {
      cancelled: true,
      unfilledQty: unExecutedQty.toString(),
      events,
    };
  }

  return { cancelled: false, unfilledQty: "0", events };
}

// this endpoint only work for the orders that are still resting on the book not being matched here
export async function handleCancelOrder(
  command: Extract<toEngine, { messageType: "CANCEL_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: { xAck: (key: string, group: string, id: string) => Promise<any> },
): Promise<void> {
  const { userId, marketId, orderId, side } = command;

  const book = getOrderBook(marketId);

  if (!book) {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: "",
      error: "MARKET_DOES_NOT_EXISTS_BRO",
    });
    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
    return;
  }

  if (side !== "BID" && side !== "ASK") {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: " ",
      error: "THE PROVIDED SIDE IS NOT VAILD VRO ",
    });

    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
    return;
  }

  const res = cancelOrderInMemory(book, userId, marketId, orderId, side);

  if (!res.cancelled) {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "REJECTED",
      data: "",
      error: "THE_ORDER_WAS_NOT_FOUND_OR_FILLED",
    });

    await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
    return;
  }

  mirrorOrderBookDepth(marketId);
  await flushDbEvents(res.events);

  await publisher.xAdd("to-backend", "*", {
    loopbackId,
    status: "SUCCESS",
    data: JSON.stringify({
      orderId,
      marketId,
      status: "CANCELLED",
      unfilledQty: res.unfilledQty,
    }),
    error: "",
  });

  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
  return;
}


export async function purgeUserOrderFromBook( usedId : string , marketId : string , book : OrderBook) : Promise<number> {

  // this function is used for the process  
   let collectedCollateral = 0 ;
   let OrdersToDelete : string[] = []; 

   

   // time to itrate over the order book now 
// this is avariable to log the remaing orders 

   for(const sideBook  of [book.asks , book.bids]){
    for(const [priceKey, level] of sideBook.entries()){
      // these are the orders that does not belong to the user 
           if(!level.orders.some(o => o.userId === usedId)) continue ; 
           
           for(const o of level.orders){

            if(o.userId === usedId){

              // this is the order that we have to work on 

              collectedCollateral += parseFloat(o.lockedMargin || "0");
              OrdersToDelete.push(o.originalOrderId);
            }
           }
            
           // here we remove the orders 
           level.orders = level.orders.filter(o=> o.userId !== usedId);

           if(level.orders.length === 0 ){

            sideBook.delete(priceKey);


           }else{
            // we change the total qty of levels 
            level.totalQty = level.orders.reduce((sum , o) => sum+ (parseFloat(o.qty)- parseFloat(o.filledQty)),0).toString();
           }


          
    }
   }


   // now time to mirror the orders as 

   if(OrdersToDelete.length > 0 ){

    for(const id of OrdersToDelete){

      DeleteMirrordOpenOrder(usedId, id);

    }
    mirrorOrderBookDepth(marketId);
   }

   return collectedCollateral ; 




} 

