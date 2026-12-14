import Decimal from "decimal.js";
import {prisma} from "db";
import { clampZero, safeDecimal, toDecimalOrZero } from "../utils/decimal";
import {
  setOrderBook,
  addMarketToBaseToken,
  getOrderBook,
  getOrCreateBookPriceLevel,
  mirrorOrderBookDepth,
  MirrorOpenOrder,
} from "../state/orderbooks";
import { setBalance } from "../state/balances";
import { flushDirtyBalances } from "../streams/publisher";
import { setPosition, getPositionKey } from "../state/positions";
import type {
  MirroredOpenOrderInput,
  OrderBook,
  Position,
  PriceLevel,
} from "../types";
import type { OrderAcceptedPayload } from "common";

export async function bootstrapEngine(): Promise<void> {
  console.log("[Engine Bootstrap] Starting state hydration from PostgreSQL");


// this file is basiicly there for the when the engine fails and then we have bring back the engine to
// a safer state now 

const markets = await prisma.market.findMany();

// we have added the base token to the market 
for(const m of markets){

    addMarketToBaseToken(m.baseToken,m.id);

    // time to fetch the last executed trade price if it exists
    const lastFill = await prisma.fill.findFirst({
      where: { marketId: m.id },
      orderBy: { createdAt: "desc" },
      select: { price: true },
    });

    const intialBook : OrderBook = {
      bids : new Map<string,PriceLevel>(),
      asks : new Map<string,PriceLevel>(),
      lastTradedPrice : lastFill ? parseFloat(lastFill.price) : 0,
      marketId : m.id,
      baseToken : m.baseToken,
      symbol : m.symbol,
      stepSize : m.stepSize,
      tickSize : m.tickSize,
    };

    setOrderBook(m.id,intialBook);



}
console.log(`Engine is now bootstrapped now ${markets.length} market`);


// time to hydrate the balances now 

const wallets = await prisma.wallet.findMany();

for(const w of wallets){

    setBalance(w.userId,{
     available_bal: w.amountAvail,
     locked_bal : w.amountLocked,
    });
}
console.log(`Wallet has been hydrated as${wallets.length} have been hydrated `);

// time for active postions 

const postions = await prisma.position.findMany({

    where : {
        size : {not : "0" }
    },
    include : {
        market: true
    },
});

for( const p of postions ){
  const dSize = safeDecimal(p.size);
  if (!dSize || dSize.isZero()) continue;

  const side = dSize.gt(0) ? "LONG" : "SHORT";
  const dAbsQty = dSize.abs();
  const lev = p.leverage > 0 ? p.leverage : 1;
  const dNotional = dAbsQty.times(toDecimalOrZero(p.entryPrice));
  const margin = dNotional.dividedBy(lev).toString();
  
  const positionObj : Position ={

    userId : p.userId,
    marketId : p.marketId,
    side ,
    qty : dAbsQty.toString(),
    baseToken : p.market.baseToken,
    entryPrice :p.entryPrice,
    margin ,
    leverage : lev.toString(),

  };

  // we create an poskey for the user as 
  const poskey = getPositionKey(p.userId,p.marketId);

  setPosition(poskey,positionObj);

}
console.log(`Hydrated ${postions.length} positions in the market `);

// time to hydraee the resting orders 

const restingOrders = await prisma.order.findMany({

    where : {
        timeInForce : "GTC",
        status : {in : ["OPEN","PARTIALLY_FILLED"]}
    },
    orderBy : {
        createdAt : "asc",
    }
});

for(const o of restingOrders){

    // the price does not exist then we move ahead 
    if(!o.price){
        continue;
    }

    const book = getOrderBook(o.marketId);
    if(!book){
        continue;
    }

    const targetSide = o.orderSide === "BID" ? "BID" : "ASK";
    const priceKey = o.price;

    // use shared level helper so hydrated levels match the cached sorted ladder helper bro
    const level = getOrCreateBookPriceLevel(book, targetSide, priceKey);

const dUnexecutedQty = clampZero(
  toDecimalOrZero(o.qty).minus(toDecimalOrZero(o.filledQty)),
);

if (dUnexecutedQty.lte(0)) continue;

const dNotional = toDecimalOrZero(o.qty).times(toDecimalOrZero(o.price));
const dInitialMargin = safeDecimal(o.initialMargin);
const calculatedLeverage =
  dInitialMargin && dInitialMargin.gt(0)
    ? Decimal.round(dNotional.dividedBy(dInitialMargin)).toString()
    : "1";

// this was just for one order here 
level.orders.push({
    userId : o.userId,
    originalOrderId : o.id,
    qty : o.qty,
    filledQty : o.filledQty,
    lockedMargin : o.lockedMargin,
    leverage : calculatedLeverage,
    reduceOnly : o.reduceOnly,
});

level.totalQty = toDecimalOrZero(level.totalQty).plus(dUnexecutedQty).toString();

const payload: MirroredOpenOrderInput = {
      orderId: o.id,
      userId: o.userId,
      marketId: o.marketId,
      orderType: o.orderType,
      orderSide: o.orderSide,
      price: o.price,
      qty: o.qty,
      filledQty: o.filledQty || "0",
      status: o.status || "OPEN",
      timeInForce: o.timeInForce,
      reduceOnly: o.reduceOnly,
      initialMargin: o.initialMargin,
      lockedMargin: o.lockedMargin,
};
MirrorOpenOrder(payload);
}

console.log(`engine has been rebuilt  ${restingOrders.length} restings orders`);

// time to dept flush to redis for the frontend to work upon 

for(const m of markets){

    mirrorOrderBookDepth(m.id);
}

    // flush all hydrated wallet hashes in one batch before engine startup finishes
    await flushDirtyBalances();

    console.log(`engine is also mirred to the backend now lets move ahead now`);

}
