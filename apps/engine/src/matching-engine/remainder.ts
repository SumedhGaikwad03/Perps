import {
  clampZero,
  Decimal,
  type OrderAcceptedPayload,
  redisPubChannels,
  type TradeTapePayload,
  type UserOrderUpdatePayload,
} from "common";
import { computeTakerReconcileDeltas } from "../orders/order-validation";
import {
  adjustBalance,
  getOrCreateBalance,
  pushWalletEvent,
} from "../state/balances";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import { deleteMirroredOpenOrder, MirrorOpenOrder } from "../state/openOrders";
import {
  canonicalizePrice,
  getOrCreateBookPriceLevel,
} from "../state/orderbooks";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents, publisher } from "../streams/publisher";
import { replyToBackend } from "../streams/replies";
import { collectTradeFee } from "./fees";
import type {
  FinalOrderStatus,
  MatchedFill,
  MatchingRunContext,
} from "./types";

// unlocks taker's non-resting margin and reconciles actual fill cost vs locked margin so we never mint unbacked collateral
export function reconcileTakerBalancesAndFees(
  ctx: MatchingRunContext,
  fills: MatchedFill[],
  dRestingMarginKept: Decimal,
): void {
  const { command, dLeverage, dExpectedLockedMargin, loopbackId, dbEvents } =
    ctx;
  const { userId } = command;

  const dLockedToRelease = clampZero(
    dExpectedLockedMargin.minus(dRestingMarginKept),
  );

  if (fills.length > 0 && !command.reduceOnly) {
    const dTotalActualSpend = fills.reduce(
      (sum, f) =>
        sum.plus(new Decimal(f.qty).times(f.price).dividedBy(dLeverage)),
      new Decimal(0),
    );
    const deltas = computeTakerReconcileDeltas(
      dLockedToRelease,
      dTotalActualSpend,
      true,
    );
    adjustBalance(userId, deltas, dbEvents);
  } else if (!command.reduceOnly) {
    if (dLockedToRelease.gt(0)) {
      const deltas = computeTakerReconcileDeltas(
        dLockedToRelease,
        new Decimal(0),
        false,
      );
      adjustBalance(userId, deltas, dbEvents);
    } else {
      pushWalletEvent(userId, getOrCreateBalance(userId), dbEvents);
    }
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
    dExpectedLockedMargin,
    loopbackId,
    externalDbEvents,
    dbEvents,
    snapshotUsers,
  } = ctx;
  const { userId, marketId, side, qty, price, orderType, orderId } = command;

  const dExecutedQty = dQty.minus(dRemainingQty);
  const executedQtyStr = dExecutedQty.toString();
  const remainingQtyStr = dRemainingQty.toString();

  let finalStatus: FinalOrderStatus;
  const shouldRestGtc =
    dRemainingQty.gt(0) &&
    orderType === "LIMIT" &&
    command.timeInForce === "GTC";

  const canonicalLimitPrice =
    orderType === "LIMIT"
      ? (canonicalizePrice(price ?? dPrice) ?? dPrice.toString())
      : null;

  let dRestingMarginKept = new Decimal(0);

  if (dRemainingQty.lte(0)) {
    finalStatus = "FILLED";
  } else if (shouldRestGtc) {
    finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN";
    const targetSideName: "BID" | "ASK" = isBid ? "BID" : "ASK";
    const restingPrice = canonicalLimitPrice ?? dPrice.toString();
    const level = getOrCreateBookPriceLevel(book, targetSideName, restingPrice);

    dRestingMarginKept = command.reduceOnly
      ? new Decimal(0)
      : dRemainingQty.times(dPrice).dividedBy(dLeverage);

    level.orders.push({
      userId,
      originalOrderId: orderId,
      qty: dQty.toString(),
      filledQty: executedQtyStr,
      leverage: dLeverage.toString(),
      lockedMargin: dRestingMarginKept.toString(),
      reduceOnly: Boolean(command.reduceOnly),
    });

    level.totalQty = new Decimal(level.totalQty || "0")
      .plus(dRemainingQty)
      .toString();
  } else {
    finalStatus = dExecutedQty.gt(0) ? "PARTIALLY_FILLED" : "CANCELLED";
  }

  reconcileTakerBalancesAndFees(ctx, fills, dRestingMarginKept);

  const initialMargin = dExpectedLockedMargin.toString();

  const orderAcceptedPayload: OrderAcceptedPayload = {
    orderId,
    marketId,
    userId,
    orderType,
    orderSide: side,
    price: canonicalLimitPrice,
    qty,
    timeInForce: command.timeInForce,
    reduceOnly: Boolean(command.reduceOnly),
    initialMargin,
    lockedMargin: dRestingMarginKept.toString(),
    status: finalStatus === "CANCELLED" ? "CANCELLED" : "OPEN",
  };

  const takerUpdateMsg: UserOrderUpdatePayload = {
    eventType: "ORDER_UPDATE",
    orderId,
    status: finalStatus,
    executeQty: executedQtyStr,
    remaningQty: remainingQtyStr,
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
    deleteMirroredOpenOrder(userId, orderId);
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
      remaningQty: remainingQtyStr,
      fills,
    },
    " ",
  );
}
