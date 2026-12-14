import {
  redisPubChannels,
  type OrderAcceptedPayload,
  type TradeTapePayload,
  type UserOrderCancelledPayload,
  type UserOrderUpdatePayload,
  type toEngine,
} from "common";
import type { DbEventEntry, OpenOrder, PriceLevel } from "../types";
import Decimal from "decimal.js";
import {
  getOrderBook,
  getOrCreateBalance,
  setBalance,
  getBalance,
  getPosition,
  MirrorOpenOrder,
  DeleteMirrordOpenOrder,
  mirrorOrderBookDepth,
  publishUserSnapshot,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";
import { updatePositionFills, computeLiquidationPrice } from "../positions";
import { DEFAULT_TRADE_FEE_RATE, INSURANCE_FUND_USER_ID } from "../config";
import { creditInsuranceFund } from "../risk";

// small helper so both maker and taker fees run through one clean path bro
// clamps to available_bal so all-in 100% margin orders never go negative or mint fake cash
function collectTradeFee(
  traderUserId: string,
  notionalUsd: number,
): { fee: number; events: DbEventEntry[] }  {
  // if the bal of the trader is gone to 0 after making a trade then we will not chagre the trader as that would result in 
  // in the minting of fake money in the system 
  if (traderUserId === INSURANCE_FUND_USER_ID || notionalUsd <= 0) {
    return { fee: 0, events: [] };
  }

  const bal = getBalance(traderUserId);
  if (!bal) return {fee : 0 , events : []};

  const avail = parseFloat(bal.available_bal);
  const rawFee = notionalUsd * DEFAULT_TRADE_FEE_RATE;
  // we make sure that the user never has negative fees in the system 
  const actualFee = Math.min(avail, rawFee);

  if (actualFee <= 0) return { fee : 0 , events : []};

  const updatedAvail = (avail - actualFee).toString();
  setBalance(traderUserId, {
    available_bal: updatedAvail,
    locked_bal: bal.locked_bal,
  });

   return {
    fee: actualFee,
    events: [
      {
        eventType: "WALLET_UPDATE",
        payload: {
          userId: traderUserId,
          amountAvail: updatedAvail,
          amountLocked: bal.locked_bal,
        },
      },
       // flattenthe array here 
      ...creditInsuranceFund(actualFee),
    ],
  };
}

export async function executeMatchingFunction(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  loopbackId: string,
) {
  // THE EXTRACT KEY WORD is used to narrow down the union types in the in the commons
  // this matching function is used by two of the endpoints in the system that makes this an common way
  // for order to execute

  // now lets start to implemtn the logic in this function
  const { userId, marketId, side, qty, price, orderType, leverage, orderId } =
    command;

    const dbEvents : DbEventEntry[]=[]; 
    const snapshotUsers = new Set<string>([userId]);

  // time to destruture the counts here

  const dQty = new Decimal(qty);
  const numQty = dQty.toNumber();

  const book = getOrderBook(marketId);

  const userLeverage = parseFloat(leverage);

  if (!book) {
    // we here are essentially returing a string that resolves to a promise
    return "book not found broo";
  }

  const numPrice = price ? parseFloat(price) : book.lastTradedPrice;

  // the logic for matching order is as follows

  let dRemaningQty = dQty;
  let remaningQty = numQty;

  // this is an fills array that will execute once in the lifecycle as how many orders can it eat in the orderbook
  // we define this array as for the the current fills that are happeining
  const fills: Array<{
    price: string;

    qty: string;
    //maker is the one who we swap with as he is the one that makes the fills possible
    makerOrderId: string;

    makerUserId: string;

    makerUserLeverage: string;

    makerMarginToRealase: string;

    makerFee?: string;

    takerFee?: string;
  }> = [];

  // we extract the type of order and then also find the matching sode that we would swap our order with
  // bid is an buy order here tbh 
  const isBid = side === "BID";

  const opposingBook = isBid ? book.asks : book.bids;

  const sortedPrices = Array.from(opposingBook.keys()).sort((a, b) => {
    // if our bid is true we sort the prices in ascending as ask are sorted ascending and bids are sorts decending

    return isBid
      ? parseFloat(a) - parseFloat(b)
      : parseFloat(b) - parseFloat(a);
  });

  // we check the orderType as fok is possible or not here

  if (command.timeInForce === "FOK") {
    let available_qty = 0;

    for (const priceKey of sortedPrices) {
      // current level price
      const levelprice = Number(priceKey);

      if (orderType === "LIMIT") {
        if (isBid && levelprice > numPrice) break;
        if (!isBid && levelprice < numPrice) break;
      }
      // lets start with extracting the first level as

      const level = opposingBook.get(priceKey);

      if (!level) {
        continue;
      }

      // skip our own resting orders in FOK check since STP will cancel them instead of filling bro
      for (const o of level.orders) {
        if (o.userId === userId) continue;
        const rem = parseFloat(o.qty) - parseFloat(o.filledQty || "0");
        if (rem > 0) available_qty += rem;
      }

      if (available_qty >= numQty) {
        break;
      }

    }

    // even at this point the availble qty is not enough to make the order
    // worth it to take this order now
    if (available_qty < numQty) {

      // TO MAKE THE TAKER GET BACK HIS COLLATERAL AS

      const bal = getOrCreateBalance(userId);

      const marginToUnlock = command.reduceOnly
        ? 0
        : (numQty * numPrice) / userLeverage;

      const newAvail = (
        parseFloat(bal.available_bal) + marginToUnlock
      ).toString();
      const newLocked = (
        parseFloat(bal.locked_bal) - marginToUnlock
      ).toString();

      setBalance(userId, {
        available_bal: newAvail,
        locked_bal: newLocked,
      });

      // time for a wallet update


       dbEvents.push({
        eventType : "WALLET_UPDATE",
        payload: {
          userId ,
          amountAvail : newAvail,
          amountLocked : newLocked
        },
       });
      // await publisher.xAdd("db-events", "*", {
      //   eventType: "WALLET_UPDATE",
      //   payload: JSON.stringify({
      //     userId,
      //     amountAvail: newAvail,
      //     amountLocked: newLocked,
      //   }),
      // });

      if (loopbackId) {
        await publisher.xAdd("to-backend", "*", {
          loopbackId,
          status: "REJECTED",
          data: "",
          error: "THE_FOK_ORDER_IS_NOT_POSSIBLE_BRO_NOT_ENOUGH_QTY",
        });
      }

      await flushDbEvents(dbEvents);
      publishUserSnapshot(userId);

      return;
    }
  }

  // now we have to check for ioc

  for (const priceKey of sortedPrices) {
    // THIS LOOP WILL KEEP ON FILLING ORDER UNITL THE REMANING QTY IS ZERO OR THREE ARE NO SUTABLE ORDERS TO SWAP AGAINST

    // this remaing qty is for the current order that the user has
    if (remaningQty <= 0) {
      break;
    } 
    const levelPrice = parseFloat(priceKey); // WE HAVE THE CURRENT BEST PRICE
    // the prices were already sorted so this made sense

    if (orderType === "LIMIT") {
      // at limit orders the best price for each table is defined as as we cant find a better price then we break it off

      if (isBid && levelPrice > numPrice) break; // ask price is greater than num price that is given to the system by user

      if (!isBid && levelPrice < numPrice) break; // bid price is greater
    }

    // is all is set for limit or simply the order is for market then
    //pull the the entrie order list  for this price key
    const priceLevel = opposingBook.get(priceKey);
    if (!priceLevel) continue;

    // time to fill the order one at a time like this

    while (priceLevel.orders.length > 0 && dRemaningQty.gt(0)) {
      // have to walk the order book to satifiy the orders we have injested

      // we extract the first order form the book

      const restingOrder = priceLevel.orders[0]!;

      const dRestingQty = new Decimal(restingOrder.qty);
      const dRestingFilled = new Decimal(restingOrder.filledQty || "0");
      const dRestingRemaining = Decimal.max(
        0,
        dRestingQty.minus(dRestingFilled),
      );

      // Self-Trade Prevention (Cancel-Maker): never let an account trade against its own resting order bro
      if (restingOrder.userId === userId) {
        priceLevel.orders.shift();
        priceLevel.totalQty = Decimal.max(
          0,
          new Decimal(priceLevel.totalQty).minus(dRestingRemaining),
        ).toString();

        const makerBal = getBalance(userId);
        if (makerBal && !restingOrder.reduceOnly) {
          const proratedLocked =
            (dRestingRemaining.toNumber() * levelPrice) /
            parseFloat(restingOrder.leverage || "1");
          const unlock = Math.min(
            proratedLocked,
            parseFloat(makerBal.locked_bal || "0"),
          );
          if (unlock > 0) {
            const newAvail = (parseFloat(makerBal.available_bal) + unlock).toString();
            const newLocked = Math.max(0, parseFloat(makerBal.locked_bal) - unlock).toString();
            setBalance(userId, { available_bal: newAvail, locked_bal: newLocked });
            dbEvents.push({
              eventType: "WALLET_UPDATE",
              payload: { userId, amountAvail: newAvail, amountLocked: newLocked },
            });
          }
        }

        DeleteMirrordOpenOrder(userId, restingOrder.originalOrderId);
        dbEvents.push({
          eventType: "ORDER_CANCELLED",
          payload: {
            orderId: restingOrder.originalOrderId,
            userId,
            marketId,
            status: "CANCELLED",
          },
        });
        const cancelledMsg: UserOrderCancelledPayload = {
          eventType: "ORDER_CANCELLED",
          orderId: restingOrder.originalOrderId,
          marketId,
          status: "CANCELLED",
        };
        publisher
          .publish(
            redisPubChannels.user(userId),
            JSON.stringify(cancelledMsg),
          )
          .catch(() => {});

        // delete empty price level before continue so zombie 0.000 levels never linger in book bro
        if (priceLevel.orders.length === 0) {
          opposingBook.delete(priceKey);
        }

        continue;
      }

      // The quantity that is matched with the order is calculated with exact Decimal math
      const dMatchQty = Decimal.min(dRemaningQty, dRestingRemaining);
      if (dMatchQty.lte(0)) {
        break;
      }

      const matchQty = dMatchQty.toNumber();
      const dMakerRemainingMargin = new Decimal(
        restingOrder.lockedMargin || "0",
      );

      const dMakerMarginToRelease = dRestingRemaining.gt(0)
        ? Decimal.min(
            dMakerRemainingMargin,
            dMatchQty.dividedBy(dRestingRemaining).times(dMakerRemainingMargin),
          )
        : new Decimal(0);

      // we push the orders that are filed into quantity so right now the inmemory array has all the executed orders in the book
      fills.push({
        price: priceKey,
        qty: dMatchQty.toString(),
        makerOrderId: restingOrder.originalOrderId!,
        makerUserId: restingOrder.userId!,
        makerUserLeverage: restingOrder.leverage! || "1",
        makerMarginToRealase: dMakerMarginToRelease.toString(),
      });

      // this is the updation in the resting order that we just filled
      const newRestingFilled = dRestingFilled.plus(dMatchQty);
      restingOrder.filledQty = newRestingFilled.toString();

      // reducing the margin for the margin is as follows as
      const newMakerLockedMargin = Decimal.max(
        0,
        dMakerRemainingMargin.minus(dMakerMarginToRelease),
      );
      restingOrder.lockedMargin = newMakerLockedMargin.toString();

      // this is the updation in the user remaing qty of the original order
      dRemaningQty = dRemaningQty.minus(dMatchQty);
      remaningQty = dRemaningQty.toNumber();

      // now the reduce the volume at the sitting order here
      const newTotalQty = Decimal.max(
        0,
        new Decimal(priceLevel.totalQty).minus(dMatchQty),
      );
      priceLevel.totalQty = newTotalQty.toString();

      const isMakerFullyFilled = newRestingFilled.gte(dRestingQty);

      // notify maker user websocket directly that their order was filled / updated now
      const makerUpdateMsg: UserOrderUpdatePayload = {
        eventType: "ORDER_UPDATE",
        orderId: restingOrder.originalOrderId,
        status: isMakerFullyFilled ? "FILLED" : "PARTIALLY_FILLED",
        executeQty: restingOrder.filledQty,
        remaningQty: Decimal.max(
          0,
          dRestingQty.minus(newRestingFilled),
        ).toString(),
      };
      publisher
        .publish(
          redisPubChannels.user(restingOrder.userId),
          JSON.stringify(makerUpdateMsg),
        )
        .catch((err) =>
          console.error("Error publishing maker order update:", err),
        );

      // if the entire order is filled then we have to dequee that order
      if (isMakerFullyFilled) {
        // this removes the order at index 0 and slides every other order by one position
        priceLevel.orders.shift();
        DeleteMirrordOpenOrder(
          restingOrder.userId,
          restingOrder.originalOrderId,
        );
      } else {
        // update maker resting order via MirrorOpenOrder so BOTH RAM index and redis open_orders stay synced bro
        MirrorOpenOrder({
          orderId: restingOrder.originalOrderId,
          userId: restingOrder.userId,
          marketId,
          orderType: "LIMIT",
          side: isBid ? "ASK" : "BID",
          price: priceKey,
          qty: restingOrder.qty,
          filledQty: restingOrder.filledQty,
          status: "PARTIALLY_FILLED",
          lockedMargin: restingOrder.lockedMargin,
          reduceOnly: restingOrder.reduceOnly,
          createdAt: Date.now(),
        });
      }

      // if all the oders at the order book are eaten then we delete that price level
      // a price level is how much order sit at the price level is (price : (total Qty & orders[])) ;
      if (priceLevel?.orders.length == 0) {
        opposingBook.delete(priceKey);
      }
    }
  }
  // update the last traded price with the most recent fills (temp array for this cycle ) in the table

  if (fills.length > 0) {
    book.lastTradedPrice = parseFloat(fills[fills.length - 1]!.price);

    // this determines what the taker and maker orders are here

    const takerSide: "LONG" | "SHORT" = isBid ? "LONG" : "SHORT";

    const makerSide: "LONG" | "SHORT" = isBid ? "SHORT" : "LONG";

    // this is time to inalise an set for the affected users as this will hold the postions
    // that we have to snapshot in the db via the redis queue called the db-events

    const affectedUsers = new Set<string>();

    // now we have to update the postions for each of the trader as
    for (const fill of fills) {
      // as we have to proccess each fill and update the postion for each of the party (maker/taker)

      const fillQty = parseFloat(fill.qty);
      const fillPrice = parseFloat(fill.price);
      const makerLeverage = parseFloat(fill.makerUserLeverage);
      // now we have extracted the makerLeverage form the fills

      // tem to release the makerLocked balance
      const makerBal = getBalance(fill.makerUserId);

      const makerMarginToRealase = parseFloat(fill.makerMarginToRealase);

      if (makerBal && makerMarginToRealase > 0) {
        //const lockedBalance = parseFloat(makerBal.locked_bal);

        //const collateralToUnlock = (fillQty * fillPrice) / makerLeverage;
        // either the entire balce gets liquadated or the maker has zero locked bal it cant go naegative
        // so we fall back to zero
        const updatedLockedBalance = Math.max(
          0,
          parseFloat(makerBal.locked_bal) - makerMarginToRealase,
        );

        // we also have to set the makers balances now in the memory now that is done now
        setBalance(fill.makerUserId, {
          available_bal: makerBal.available_bal,
          locked_bal: updatedLockedBalance.toString(),
        });


        // this is the wya to db updat here as 

        dbEvents.push({
          eventType : "WALLET_UPDATE",
          payload : {
            userId: 
            fill.makerUserId,
          amountAvail: makerBal.available_bal,
          amountLocked : updatedLockedBalance.toString(),
          },
        });
        // await publisher.xAdd("db-events", "*", {
        //   eventType: "WALLET_UPDATE",
        //   payload: JSON.stringify({
        //     userId: fill.makerUserId,
        //     amountAvail: makerBal.available_bal,
        //     amountLocked: updatedLockedBalance.toString(),
        //   }),
        // });
      }

      //

      // this is for the taker id
      await updatePositionFills(
        userId,
        marketId,
        book.baseToken,
        takerSide,
        fill.qty,
        fill.price,
        userLeverage.toString(),
      );

      // this is for the maker id

      await updatePositionFills(
        fill.makerUserId,
        marketId,
        book.baseToken,
        makerSide,
        fill.qty,
        fill.price,
        makerLeverage.toString(),
      );

      // take a tiny 0.02% cut from the maker after position fills finish so closing trades can pay out of released pnl
      const makerFeeResult = collectTradeFee(
        fill.makerUserId,
        fillQty * fillPrice,
      );
      fill.makerFee = makerFeeResult.fee.toString();

      dbEvents.push(...makerFeeResult.events);
      // now to record the taker and the maker id for db updation of postion
      // as its a set all the dublicated values are already handled

      affectedUsers.add(userId);
      affectedUsers.add(fill.makerUserId);
      snapshotUsers.add(fill.makerUserId);
    }

    // now the loop to update the postion as

    for (const affectedUserId of affectedUsers) {
      const posKey = `${affectedUserId}:${marketId}`;

      const currentPosition = getPosition(posKey);

      // reuse computeLiquidationPrice so db sync uses DefaultMrr just like position state
      const liqPriceStr = currentPosition
        ? computeLiquidationPrice(
            currentPosition.side,
            currentPosition.entryPrice,
            currentPosition.leverage,
          )
        : null;

      // if the postion exist then we can just push that current postion to the db if the postion does not exist then that means
      // the postionn was deleted by the in memory array so we just update the size of the postion to be zero
      const payload = currentPosition
        ? {
            userId: affectedUserId,
            marketId,
            size:
              currentPosition.side === "LONG"
                ? currentPosition?.qty
                : `-${currentPosition?.qty}`,
            entryPrice: currentPosition?.entryPrice,
            leverage: Number(currentPosition?.leverage),
            liquidationPrice: liqPriceStr,
          }
        : {
            userId: affectedUserId,
            marketId,
            size: "0",
            entryPrice: "0",
            leverage: 0,
            liquidationPrice: null,
          };


          dbEvents.push({
            eventType : "POSITION_UPDATED",
             payload
          }); 
      // await publisher.xAdd("db-events", "*", {
      //   eventType: "POSITION_UPDATED",
      //   payload: JSON.stringify(payload),
      // });
    }
  }
  // this is now the post matching logic , the order that could be swapped is swaped alrady we can move ahead from here so this cycle is over

  let finalStatus: "FILLED" | "PARTIALLY_FILLED" | "OPEN" | "CANCELLED";

  finalStatus = "OPEN";

  const dExecutedQty = dQty.minus(dRemaningQty);
  const exuctedQty = dExecutedQty.toNumber();
  const executedQtyStr = dExecutedQty.toString();
  const remaningQtyStr = dRemaningQty.toString();

  if (dRemaningQty.lte(0)) {
    finalStatus = "FILLED";
    DeleteMirrordOpenOrder(userId, orderId);
    //return ;
  } else {
    //in case of a limit order we debralrt did not match the order as we dont have the required price but orders still exist
    if (orderType === "LIMIT" && command.timeInForce === "GTC") {
      finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN";

      // all the unfinished limit order must sit on the same side of the order book for all
      const targetSide = isBid ? book.bids : book.asks;

      // this is the price that the order was places upon
      const restingPrice = price!;

      // get all the orders at the that level & we add volume to that level
      let level = targetSide.get(restingPrice);

      if (!level) {
        // if current price level does not exist then we create our own price
        // this is the
        level = {
          totalQty: "0",
          orders: [],
        };

        targetSide.set(restingPrice, level);
      }
      // if the that

      //pushing our order to the level that was needed
      const restingMarginLocked = command.reduceOnly
        ? "0"
        : ((remaningQty * numPrice) / userLeverage).toString();
      // currently the order sits on the orderbook so we have to push that order to the in memory array of open positions
      //
      level.orders.push({
        userId,
        originalOrderId: orderId,
        qty: dQty.toString(),
        filledQty: executedQtyStr,
        leverage: userLeverage.toString(),
        lockedMargin: restingMarginLocked,
        reduceOnly: Boolean(command.reduceOnly),
      });

      // now we have to mirror the open order in the
      //updating the depth of the order for that level with Decimal so no 1e-17 float dust stays bro
      level.totalQty = new Decimal(level.totalQty || "0")
        .plus(dRemaningQty)
        .toString();
    } else {
      // THIS IS WHEN THE  limit ioc is here
      finalStatus = exuctedQty > 0 ? "PARTIALLY_FILLED" : "CANCELLED";

      // calculate collateral locked for unfullfiled portain
      // there is no point in holding the unused margin in this

      const unusedMargin = command.reduceOnly
        ? 0
        : (remaningQty * numPrice) / userLeverage;

      if (unusedMargin > 0) {
        const latestBalance = getBalance(userId);

        setBalance(userId, {
          available_bal: (
            parseFloat(latestBalance!.available_bal) + unusedMargin
          ).toString(),
          locked_bal: (
            parseFloat(latestBalance!.locked_bal) - unusedMargin
          ).toString(),
        });
      }
    }
  }

  // now we unlock the collateral for the taker as well because the filled amount is now part of the postion
  // and if there was price improvment refund we send that back to available bal
  if (fills.length > 0 && !command.reduceOnly) {
    const totalActualSpend = fills.reduce(
      (sum, f) =>
        sum + (parseFloat(f.qty) * parseFloat(f.price)) / userLeverage,
      0,
    );

    // the num price is not nessaryly the corret methos its a rough estimation of the spends this num price is
    // the last traded price in the system
    const expectedSpent = (exuctedQty * numPrice) / userLeverage;

    const priceImprovementRefund = Math.max(
      0,
      expectedSpent - totalActualSpend,
    );

    const latestBalance = getOrCreateBalance(userId);

    // release the executed margin from locked bal since it now lives in postions
    // and add the price improvment refund back to avail balance
    const newLockedBal = Math.max(
      0,
      parseFloat(latestBalance.locked_bal) -
        totalActualSpend -
        priceImprovementRefund,
    ).toString();

    const newAvailBal = (
      parseFloat(latestBalance.available_bal) + priceImprovementRefund
    ).toString();

    setBalance(userId, {
      available_bal: newAvailBal,
      locked_bal: newLockedBal,
    });

    // sync the taker balance to postgress through db events
       dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId,
        amountAvail: newAvailBal,
        amountLocked: newLockedBal,
      },
    });
  }

  // charge the taker trade fee per fill so db-events records exact takerFee on each fill bro
  const isInternalRiskClose = loopbackId === "";
  if (fills.length > 0 && !isInternalRiskClose) {
    for (const fill of fills) {
      const fillNotional = parseFloat(fill.qty) * parseFloat(fill.price);
      const takerFeePaid = await collectTradeFee(userId, fillNotional);
      fill.takerFee = takerFeePaid.toString();

      dbEvents.push(...takerFeePaid.events);
    }
  }
  // the full order is now completed its order

  const remainingOrderMargin =
    orderType === "LIMIT" && remaningQty > 0 && !command.reduceOnly
      ? (numQty * numPrice) / userLeverage
      : 0;

  const initialMargin = command.reduceOnly
    ? 0
    : (numQty * numPrice) / userLeverage;

  const OrderAcceptedPayload: OrderAcceptedPayload = {
    orderId,
    marketId,
    userId,
    orderType,
    orderSide: side,
    price: orderType === "LIMIT" ? price! : null,
    qty,
    timeInForce: command.timeInForce,
    reduceOnly: Boolean(command.reduceOnly),
    initialMargin: initialMargin.toString(),
    lockedMargin: remainingOrderMargin.toString(),
  };
  // this is we havt to tell the user that the order is done and is ready a that info should go to the
  // dashboard websocket now
  const takerUpdateMsg: UserOrderUpdatePayload = {
    eventType: "ORDER_UPDATE",
    orderId,
    status: finalStatus,
    executeQty: executedQtyStr,
    remaningQty: remaningQtyStr,
  };
  publisher
    .publish(
      redisPubChannels.user(userId),
      JSON.stringify(takerUpdateMsg),
    )
    .catch((err) => `The error is defined as ${err}`);

  dbEvents.push({
    eventType: "ORDER_ACCEPTED",
    payload: OrderAcceptedPayload,
  });

  if (
    orderType === "LIMIT" &&
    command.timeInForce === "GTC" &&
    dRemaningQty.gt(0)
  ) {
    MirrorOpenOrder({
      ...OrderAcceptedPayload,
      filledQty: executedQtyStr,
      status: dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN",
    } as any);
  } else {
    // If order was IOC, FOK, MARKET, or 100% FILLED, ensure it does not sit in open_orders mirror
    DeleteMirrordOpenOrder(userId, orderId);
  }

  // only push TRADE_EXECUTED to db-events when an actual fill happened bro
  if (fills.length > 0) {
    dbEvents.push({
      eventType: "TRADE_EXECUTED",
      payload: {
        takerUserId: userId,
        takerOrderId: orderId,
        marketId,
        fills,
      },
    });
  }

  // time to broadcast all executed trades to websocket subscribers now
  if (fills.length > 0) {
    const tradeTapeObj: TradeTapePayload = {
      marketId,
      symbol: book.symbol,
      fills,
      timestamp: Date.now(),
    };
    const tradePayload = JSON.stringify(tradeTapeObj);
    publisher
      .publish(redisPubChannels.trades(marketId), tradePayload)
      .catch((err) =>
        console.error("Error publishing trades by marketId:", err),
      );
    publisher
      .publish(redisPubChannels.trades(book.symbol), tradePayload)
      .catch((err) => console.error("Error publishing trades by symbol:", err));
  }

  mirrorOrderBookDepth(marketId);

  // push full RAM state snapshots to every touched non-bot user so UI doesnt need to poll /user/live bro
  for (const uid of snapshotUsers) {
    publishUserSnapshot(uid);
  }

  // flush all queued matching db-events in one atomic redis multi() round-trip bro
  await flushDbEvents(dbEvents);

  if (loopbackId) {
    await publisher.xAdd("to-backend", "*", {
      loopbackId,
      status: "SUCCESS",
      data: JSON.stringify({
        orderId,
        marketId,
        status: finalStatus,
        exuctedQty: executedQtyStr,
        remaningQty: remaningQtyStr,
        fills,
      }),
      error: " ", // keeping it at top level so its easy to exectue at the top level
    });
  }
}

// Creates an empty price level
export function createPriceLevel(): PriceLevel {
  return {
    totalQty: "0",
    orders: [],
  };
}

// Inserts an order into a price level queue and updates the total quantity
export function addOrderToLevel(
  level: PriceLevel,
  order: OpenOrder,
  orderQty: number,
): void {
  level.orders.push(order);
  level.totalQty = new Decimal(level.totalQty || "0").plus(orderQty).toString();
}

// Delegates order execution to the core matching engine
export async function executeOrder(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  loopbackId: string,
  streamEntryId: string,
) {
  return executeMatchingFunction(command, loopbackId);
}

// Precision validation re-exports
export * from "../utils/precision";

// Validation result for order parameter verification
export interface OrderValidationResult {
  isValid: boolean;
  error?: string;
}
