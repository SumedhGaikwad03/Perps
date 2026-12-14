import Decimal from "decimal.js";
import {
  redisPubChannels,
  type OrderAcceptedPayload,
  type TradeTapePayload,
  type UserOrderUpdatePayload,
} from "common";
import {
  DeleteMirrordOpenOrder,
  MirrorOpenOrder,
  adjustBalance,
  getBalance,
  getOrCreateBalance,
  getOrCreateBookPriceLevel,
  mirrorOrderBookDepth,
  publishUserSnapshot,
  pushWalletEvent,
} from "../state";
import { flushDbEvents, publisher } from "../streams/publisher";
import { replyToBackend } from "../streams/replies";
import { clampZero } from "../utils/decimal";
import { collectTradeFee } from "./fees";
import type {
  FinalOrderStatus,
  MatchedFill,
  MatchingRunContext,
} from "./types";

function reconcileTakerBalancesAndFees(
  ctx: MatchingRunContext,
  fills: MatchedFill[],
  dExecutedQty: Decimal,
): void {
  const { command, dPrice, dLeverage, loopbackId, dbEvents } = ctx;
  const { userId } = command;

  if (fills.length > 0 && !command.reduceOnly) {
    const dTotalActualSpend = fills.reduce(
      (sum, f) =>
        sum.plus(new Decimal(f.qty).times(f.price).dividedBy(dLeverage)),
      new Decimal(0),
    );
    const dExpectedSpent = dExecutedQty.times(dPrice).dividedBy(dLeverage);
    const dPriceImprovementRefund = clampZero(
      dExpectedSpent.minus(dTotalActualSpend),
    );

    adjustBalance(
      userId,
      {
        availDelta: dPriceImprovementRefund,
        lockedDelta: dTotalActualSpend.plus(dPriceImprovementRefund).neg(),
      },
      dbEvents,
    );
  } else if (!command.reduceOnly) {
    pushWalletEvent(userId, getOrCreateBalance(userId), dbEvents);
  }

  const isInternalRiskClose = loopbackId === "";
  if (fills.length > 0 && !isInternalRiskClose) {
    for (const fill of fills) {
      const dFillNotional = new Decimal(fill.qty).times(fill.price);
      const takerFeePaid = collectTradeFee(userId, dFillNotional);
      fill.takerFee = takerFeePaid.fee.toString();
      dbEvents.push(...takerFeePaid.events);
    }
  }
}

export async function finalizeOrderRemainder(
  ctx: MatchingRunContext,
  fills: MatchedFill[],
  dRemainingQty: Decimal,
): Promise<void> {
  const {
    command,
    book,
    isBid,
    dQty,
    dPrice,
    dLeverage,
    loopbackId,
    externalDbEvents,
    dbEvents,
    snapshotUsers,
  } = ctx;
  const { userId, marketId, side, qty, price, orderType, orderId } = command;

  const dExecutedQty = dQty.minus(dRemainingQty);
  const executedQtyStr = dExecutedQty.toString();
  const remaningQtyStr = dRemainingQty.toString();

  let finalStatus: FinalOrderStatus;
  const shouldRestGtc =
    dRemainingQty.gt(0) &&
    orderType === "LIMIT" &&
    command.timeInForce === "GTC";

  if (dRemainingQty.lte(0)) {
    finalStatus = "FILLED";
  } else if (shouldRestGtc) {
    finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN";
    const targetSideName: "BID" | "ASK" = isBid ? "BID" : "ASK";
    const restingPrice = price!;
    const level = getOrCreateBookPriceLevel(book, targetSideName, restingPrice);

    const restingMarginLocked = command.reduceOnly
      ? "0"
      : dRemainingQty.times(dPrice).dividedBy(dLeverage).toString();

    level.orders.push({
      userId,
      originalOrderId: orderId,
      qty: dQty.toString(),
      filledQty: executedQtyStr,
      leverage: dLeverage.toString(),
      lockedMargin: restingMarginLocked,
      reduceOnly: Boolean(command.reduceOnly),
    });

    level.totalQty = new Decimal(level.totalQty || "0")
      .plus(dRemainingQty)
      .toString();
  } else {
    finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "CANCELLED";
    const dUnusedMargin = command.reduceOnly
      ? new Decimal(0)
      : dRemainingQty.times(dPrice).dividedBy(dLeverage);

    if (dUnusedMargin.gt(0) && getBalance(userId)) {
      adjustBalance(userId, {
        availDelta: dUnusedMargin,
        lockedDelta: dUnusedMargin.neg(),
      });
    }
  }

  reconcileTakerBalancesAndFees(ctx, fills, dExecutedQty);

  const remainingOrderMargin =
    orderType === "LIMIT" && dRemainingQty.gt(0) && !command.reduceOnly
      ? dQty.times(dPrice).dividedBy(dLeverage).toString()
      : "0";

  const initialMargin = command.reduceOnly
    ? "0"
    : dQty.times(dPrice).dividedBy(dLeverage).toString();

  const orderAcceptedPayload: OrderAcceptedPayload = {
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

  const takerUpdateMsg: UserOrderUpdatePayload = {
    eventType: "ORDER_UPDATE",
    orderId,
    status: finalStatus,
    executeQty: executedQtyStr,
    remaningQty: remaningQtyStr,
  };
  publisher
    .publish(redisPubChannels.user(userId), JSON.stringify(takerUpdateMsg))
    .catch((err) => console.error("Error publishing taker order update:", err));

  dbEvents.push({
    eventType: "ORDER_ACCEPTED",
    payload: orderAcceptedPayload,
  });

  if (shouldRestGtc) {
    MirrorOpenOrder({
      ...orderAcceptedPayload,
      filledQty: executedQtyStr,
      status: dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN",
    });
  } else {
    DeleteMirrordOpenOrder(userId, orderId);
  }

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

  for (const uid of snapshotUsers) {
    publishUserSnapshot(uid);
  }

  if (!externalDbEvents) {
    await flushDbEvents(dbEvents);
  }

  await replyToBackend(
    loopbackId,
    "SUCCESS",
    {
      orderId,
      marketId,
      status: finalStatus,
      exuctedQty: executedQtyStr,
      remaningQty: remaningQtyStr,
      fills,
    },
    " ",
  );
}
