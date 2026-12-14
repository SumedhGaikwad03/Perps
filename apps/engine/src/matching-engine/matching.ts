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
  getSortedBookPrices,
  getOrCreateBookPriceLevel,
  deleteBookPriceLevel,
  getUserOpenOrdersMap,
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
import { clampZero, safeDecimal, toDecimalOrZero } from "../utils/decimal";

// small helper so both maker and taker fees run through one clean path bro
// clamps to available_bal so all-in 100% margin orders never go negative or mint fake cash
function collectTradeFee(
  traderUserId: string,
  notionalUsd: Decimal.Value,
): { fee: Decimal; events: DbEventEntry[] } {
  // if the bal of the trader is gone to 0 after making a trade then we will not chagre the trader as that would result in
  // in the minting of fake money in the system
  const dNotional = safeDecimal(notionalUsd);
  if (
    traderUserId === INSURANCE_FUND_USER_ID ||
    !dNotional ||
    dNotional.lte(0)
  ) {
    return { fee: new Decimal(0), events: [] };
  }

  const bal = getBalance(traderUserId);
  if (!bal) return { fee: new Decimal(0), events: [] };

  const dAvail = toDecimalOrZero(bal.available_bal);
  const dRawFee = dNotional.times(DEFAULT_TRADE_FEE_RATE);
  // we make sure that the user never has negative fees in the system
  const dActualFee = Decimal.min(dAvail, dRawFee);

  if (dActualFee.lte(0)) return { fee: new Decimal(0), events: [] };

  const updatedAvail = dAvail.minus(dActualFee).toString();
  setBalance(traderUserId, {
    available_bal: updatedAvail,
    locked_bal: bal.locked_bal,
  });

  return {
    fee: dActualFee,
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
      ...creditInsuranceFund(dActualFee),
    ],
  };
}

export async function executeMatchingFunction(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  loopbackId: string,
  externalDbEvents?: DbEventEntry[],
) {
  // THE EXTRACT KEY WORD is used to narrow down the union types in the in the commons
  // this matching function is used by two of the endpoints in the system that makes this an common way
  // for order to execute

  // now lets start to implemtn the logic in this function
  const { userId, marketId, side, qty, price, orderType, leverage, orderId } =
    command;

  const dbEvents: DbEventEntry[] = externalDbEvents ?? [];
  const snapshotUsers = new Set<string>([userId]);

  // time to destruture the counts here

  const dQty = new Decimal(qty);

  const book = getOrderBook(marketId);

  const dLeverage = safeDecimal(leverage) ?? new Decimal(1);

  if (!book) {
    // we here are essentially returing a string that resolves to a promise
    return "book not found broo";
  }

  const dPrice = price
    ? (safeDecimal(price) ?? new Decimal(0))
    : new Decimal(book.lastTradedPrice);
  const numPrice = dPrice.toNumber();

  // the logic for matching order is as follows

  let dRemaningQty = dQty;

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
  const opposingSide: "BID" | "ASK" = isBid ? "ASK" : "BID";
  const opposingBook = isBid ? book.asks : book.bids;

  // pull cached sorted price keys instead of copying & sorting opposingBook.keys() on every order bro
  const sortedPrices = getSortedBookPrices(book, opposingSide);

  // check top-of-book in O(1) so non-crossing passive limit orders skip FOK checks & loop cloning bro
  const bestOpposingPrice = sortedPrices.length > 0 ? parseFloat(sortedPrices[0]!) : NaN;
  const canCrossBook =
    sortedPrices.length > 0 &&
    (orderType === "MARKET" ||
      (isBid ? bestOpposingPrice <= numPrice : bestOpposingPrice >= numPrice));

  // we check the orderType as fok is possible or not here

  if (command.timeInForce === "FOK") {
    let dAvailableQty = new Decimal(0);

    if (canCrossBook) {
      // find any levels containing our own resting orders so clean levels read level.totalQty in O(1) bro
      const takerOpenOrders = getUserOpenOrdersMap(userId);
      let takerSelfPrices: Set<string> | null = null;
      if (takerOpenOrders && takerOpenOrders.size > 0) {
        for (const openOrder of takerOpenOrders.values()) {
          if (openOrder.marketId !== marketId || openOrder.price == null) continue;
          const openSide = openOrder.orderSide || openOrder.side;
          if (openSide === opposingSide) {
            if (!takerSelfPrices) takerSelfPrices = new Set<string>();
            takerSelfPrices.add(String(openOrder.price));
          }
        }
      }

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

        if (takerSelfPrices?.has(priceKey)) {
          // skip our own resting orders in FOK check since STP will cancel them instead of filling bro
          for (const o of level.orders) {
            if (o.userId === userId) continue;
            const dRem = clampZero(
              toDecimalOrZero(o.qty).minus(toDecimalOrZero(o.filledQty)),
            );
            if (dRem.gt(0)) dAvailableQty = dAvailableQty.plus(dRem);
          }
        } else {
          const dLvlQty = toDecimalOrZero(level.totalQty);
          if (dLvlQty.gt(0)) dAvailableQty = dAvailableQty.plus(dLvlQty);
        }

        if (dAvailableQty.gte(dQty)) {
          break;
        }
      }
    }

    // even at this point the availble qty is not enough to make the order
    // worth it to take this order now
    if (dAvailableQty.lt(dQty)) {

      // TO MAKE THE TAKER GET BACK HIS COLLATERAL AS

      const bal = getOrCreateBalance(userId);

      const dMarginToUnlock = command.reduceOnly
        ? new Decimal(0)
        : dQty.times(dPrice).dividedBy(dLeverage);

      const newAvail = toDecimalOrZero(bal.available_bal)
        .plus(dMarginToUnlock)
        .toString();
      const newLocked = clampZero(
        toDecimalOrZero(bal.locked_bal).minus(dMarginToUnlock),
      ).toString();

      setBalance(userId, {
        available_bal: newAvail,
        locked_bal: newLocked,
      });

      // queue wallet unlock so all db-events flush together at the end
       dbEvents.push({
        eventType : "WALLET_UPDATE",
        payload: {
          userId ,
          amountAvail : newAvail,
          amountLocked : newLocked
        },
       });

      if (loopbackId) {
        await publisher.xAdd("to-backend", "*", {
          loopbackId,
          status: "REJECTED",
          data: "",
          error: "THE_FOK_ORDER_IS_NOT_POSSIBLE_BRO_NOT_ENOUGH_QTY",
        });
      }

      if (!externalDbEvents) {
        await flushDbEvents(dbEvents);
      }
      publishUserSnapshot(userId);

      return;
    }
  }

  // now we have to check for ioc

  // walk a shallow snapshot of the cached ladder so level deletions dont shift indexes mid-loop bro
  if (canCrossBook) {
  for (const priceKey of [...sortedPrices]) {
    // THIS LOOP WILL KEEP ON FILLING ORDER UNITL THE REMANING QTY IS ZERO OR THREE ARE NO SUTABLE ORDERS TO SWAP AGAINST

    // this remaing qty is for the current order that the user has
    if (dRemaningQty.lte(0)) {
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
          const dMakerLev = toDecimalOrZero(restingOrder.leverage || "1");
          const dProratedLocked = dRestingRemaining
            .times(priceKey)
            .dividedBy(dMakerLev.gt(0) ? dMakerLev : 1);
          const dMakerLocked = toDecimalOrZero(makerBal.locked_bal);
          const dUnlock = Decimal.min(dProratedLocked, dMakerLocked);
          if (dUnlock.gt(0)) {
            const newAvail = toDecimalOrZero(makerBal.available_bal)
              .plus(dUnlock)
              .toString();
            const newLocked = clampZero(dMakerLocked.minus(dUnlock)).toString();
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
          deleteBookPriceLevel(book, opposingSide, priceKey);
        }

        continue;
      }

      // The quantity that is matched with the order is calculated with exact Decimal math
      const dMatchQty = Decimal.min(dRemaningQty, dRestingRemaining);
      if (dMatchQty.lte(0)) {
        break;
      }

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
        deleteBookPriceLevel(book, opposingSide, priceKey);
      }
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

      const dFillQty = new Decimal(fill.qty);
      const dFillPrice = new Decimal(fill.price);
      // now we have extracted the makerLeverage form the fills

      // tem to release the makerLocked balance
      const makerBal = getBalance(fill.makerUserId);

      const dMakerMarginToRelease = toDecimalOrZero(fill.makerMarginToRealase);

      if (makerBal && dMakerMarginToRelease.gt(0)) {
        // clamp to 0 so maker locked balance never drops negative on partial/edge fills
        const updatedLockedBalance = clampZero(
          toDecimalOrZero(makerBal.locked_bal).minus(dMakerMarginToRelease),
        ).toString();

        // we also have to set the makers balances now in the memory now that is done now
        setBalance(fill.makerUserId, {
          available_bal: makerBal.available_bal,
          locked_bal: updatedLockedBalance,
        });

        // queue maker locked-balance unlock into dbEvents batch
        dbEvents.push({
          eventType: "WALLET_UPDATE",
          payload: {
            userId: fill.makerUserId,
            amountAvail: makerBal.available_bal,
            amountLocked: updatedLockedBalance,
          },
        });
      }

      //

      // update taker and maker positions synchronously in RAM (all dbEvents flush together at the end)
      updatePositionFills(
        userId,
        marketId,
        book.baseToken,
        takerSide,
        fill.qty,
        fill.price,
        dLeverage.toString(),
        dbEvents,
      );

      updatePositionFills(
        fill.makerUserId,
        marketId,
        book.baseToken,
        makerSide,
        fill.qty,
        fill.price,
        fill.makerUserLeverage,
        dbEvents,
      );

      // take a tiny 0.02% cut from the maker after position fills finish so closing trades can pay out of released pnl
      const makerFeeResult = collectTradeFee(
        fill.makerUserId,
        dFillQty.times(dFillPrice),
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


          // queue position sync into dbEvents batch instead of writing inside the loop
          dbEvents.push({
            eventType : "POSITION_UPDATED",
             payload
          });
    }
  }
  // this is now the post matching logic , the order that could be swapped is swaped alrady we can move ahead from here so this cycle is over

  let finalStatus: "FILLED" | "PARTIALLY_FILLED" | "OPEN" | "CANCELLED";

  finalStatus = "OPEN";

  const dExecutedQty = dQty.minus(dRemaningQty);
  const executedQtyStr = dExecutedQty.toString();
  const remaningQtyStr = dRemaningQty.toString();

  if (dRemaningQty.lte(0)) {
    finalStatus = "FILLED";
    // order is 100% filled so clear it from the open orders mirror
    DeleteMirrordOpenOrder(userId, orderId);
  } else {
    //in case of a limit order we debralrt did not match the order as we dont have the required price but orders still exist
    if (orderType === "LIMIT" && command.timeInForce === "GTC") {
      finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN";

      // all the unfinished limit order must sit on the same side of the order book for all
      const targetSideName: "BID" | "ASK" = isBid ? "BID" : "ASK";

      // this is the price that the order was places upon
      const restingPrice = price!;

      // create/fetch level through helper so the cached sorted price ladder updates incrementally bro
      const level = getOrCreateBookPriceLevel(book, targetSideName, restingPrice);
      // if the that

      //pushing our order to the level that was needed
      const restingMarginLocked = command.reduceOnly
        ? "0"
        : dRemaningQty.times(dPrice).dividedBy(dLeverage).toString();
      // currently the order sits on the orderbook so we have to push that order to the in memory array of open positions
      //
      level.orders.push({
        userId,
        originalOrderId: orderId,
        qty: dQty.toString(),
        filledQty: executedQtyStr,
        leverage: dLeverage.toString(),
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
      finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "CANCELLED";

      // calculate collateral locked for unfullfiled portain
      // there is no point in holding the unused margin in this

      const dUnusedMargin = command.reduceOnly
        ? new Decimal(0)
        : dRemaningQty.times(dPrice).dividedBy(dLeverage);

      if (dUnusedMargin.gt(0)) {
        const latestBalance = getBalance(userId);
        if (latestBalance) {
          setBalance(userId, {
            available_bal: toDecimalOrZero(latestBalance.available_bal)
              .plus(dUnusedMargin)
              .toString(),
            locked_bal: clampZero(
              toDecimalOrZero(latestBalance.locked_bal).minus(dUnusedMargin),
            ).toString(),
          });
        }
      }
    }
  }

  // now we unlock the collateral for the taker as well because the filled amount is now part of the postion
  // and if there was price improvment refund we send that back to available bal
  if (fills.length > 0 && !command.reduceOnly) {
    const dTotalActualSpend = fills.reduce(
      (sum, f) =>
        sum.plus(new Decimal(f.qty).times(f.price).dividedBy(dLeverage)),
      new Decimal(0),
    );

    // the num price is not nessaryly the corret methos its a rough estimation of the spends this num price is
    // the last traded price in the system
    const dExpectedSpent = dExecutedQty.times(dPrice).dividedBy(dLeverage);

    const dPriceImprovementRefund = clampZero(
      dExpectedSpent.minus(dTotalActualSpend),
    );

    const latestBalance = getOrCreateBalance(userId);

    // release the executed margin from locked bal since it now lives in postions
    // and add the price improvment refund back to avail balance
    const newLockedBal = clampZero(
      toDecimalOrZero(latestBalance.locked_bal)
        .minus(dTotalActualSpend)
        .minus(dPriceImprovementRefund),
    ).toString();

    const newAvailBal = toDecimalOrZero(latestBalance.available_bal)
      .plus(dPriceImprovementRefund)
      .toString();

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
  } else if (!command.reduceOnly) {
    // Ensure 0-fill GTC locks and 0-fill IOC unlocks sync final taker balance to Postgres.
    const latestBalance = getOrCreateBalance(userId);
    dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId,
        amountAvail: latestBalance.available_bal,
        amountLocked: latestBalance.locked_bal,
      },
    });
  }

  // charge the taker trade fee per fill so db-events records exact takerFee on each fill bro
  const isInternalRiskClose = loopbackId === "";
  if (fills.length > 0 && !isInternalRiskClose) {
    for (const fill of fills) {
      const dFillNotional = new Decimal(fill.qty).times(fill.price);
      const takerFeePaid = collectTradeFee(userId, dFillNotional);
      fill.takerFee = takerFeePaid.fee.toString();

      dbEvents.push(...takerFeePaid.events);
    }
  }
  // the full order is now completed its order

  const remainingOrderMargin =
    orderType === "LIMIT" && dRemaningQty.gt(0) && !command.reduceOnly
      ? dQty.times(dPrice).dividedBy(dLeverage).toString()
      : "0";

  const initialMargin = command.reduceOnly
    ? "0"
    : dQty.times(dPrice).dividedBy(dLeverage).toString();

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
    initialMargin,
    lockedMargin: remainingOrderMargin,
    status: finalStatus === "CANCELLED" ? "CANCELLED" : "OPEN",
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
    .catch((err) => console.error("Error publishing taker order update:", err));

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
    });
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

  // flush queued db-events once here unless an outer risk batch (liquidation/funding) owns the flush
  if (!externalDbEvents) {
    await flushDbEvents(dbEvents);
  }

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
