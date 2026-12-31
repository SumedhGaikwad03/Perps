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
import {
  flushDbEvents,
  publishChannelMessage,
} from "../streams/publisher";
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
  restingMarginKept: Decimal,
): void {
  const { command, leverage, expectedLockedMargin, dbEvents } = ctx;
  const { userId } = command;

  const lockedToRelease = clampZero(
    expectedLockedMargin.minus(restingMarginKept),
  );

  if (fills.length > 0 && !command.reduceOnly) {
    const totalActualSpend = fills.reduce(
      (sum, fill) =>
        sum.plus(new Decimal(fill.qty).times(fill.price).dividedBy(leverage)),
      new Decimal(0),
    );
    const deltas = computeTakerReconcileDeltas(
      lockedToRelease,
      totalActualSpend,
      true,
    );
    adjustBalance(userId, deltas, dbEvents);
  } else if (!command.reduceOnly) {
    if (lockedToRelease.gt(0)) {
      const deltas = computeTakerReconcileDeltas(
        lockedToRelease,
        new Decimal(0),
        false,
      );
      adjustBalance(userId, deltas, dbEvents);
    } else {
      pushWalletEvent(userId, getOrCreateBalance(userId), dbEvents);
    }
  }

  const isInternalRiskClose = Boolean(ctx.isInternalRiskClose);
  if (fills.length > 0 && !isInternalRiskClose) {
    for (const fill of fills) {
      const fillNotional = new Decimal(fill.qty).times(fill.price);
      const takerFeePaid = collectTradeFee(userId, fillNotional);
      fill.takerFee = takerFeePaid.fee.toString();
      dbEvents.push(...takerFeePaid.events);
    }
  }
}

export async function finalizeOrderRemainder(
  ctx: MatchingRunContext,
  fills: MatchedFill[],
  remainingQty: Decimal,
): Promise<void> {
  const {
    command,
    book,
    isBid,
    orderQty,
    orderPrice,
    leverage,
    expectedLockedMargin,
    loopbackId,
    externalDbEvents,
    dbEvents,
    snapshotUsers,
  } = ctx;
  const { userId, marketId, side, qty, price, orderType, orderId } = command;

  const executedQty = orderQty.minus(remainingQty);
  const executedQtyStr = executedQty.toString();
  const remainingQtyStr = remainingQty.toString();

  let finalStatus: FinalOrderStatus;
  const shouldRestGtc =
    remainingQty.gt(0) &&
    orderType === "LIMIT" &&
    command.timeInForce === "GTC";

  const canonicalLimitPrice =
    orderType === "LIMIT"
      ? (canonicalizePrice(price ?? orderPrice) ?? orderPrice.toString())
      : null;

  let restingMarginKept = new Decimal(0);

  if (remainingQty.lte(0)) {
    finalStatus = "FILLED";
  } else if (shouldRestGtc) {
    finalStatus = executedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN";
    const targetSideName: "BID" | "ASK" = isBid ? "BID" : "ASK";
    const restingPrice = canonicalLimitPrice ?? orderPrice.toString();
    const level = getOrCreateBookPriceLevel(book, targetSideName, restingPrice);

    restingMarginKept = command.reduceOnly
      ? new Decimal(0)
      : remainingQty.times(orderPrice).dividedBy(leverage);

    level.orders.push({
      userId,
      originalOrderId: orderId,
      qty: orderQty.toString(),
      filledQty: executedQtyStr,
      leverage: leverage.toString(),
      lockedMargin: restingMarginKept.toString(),
      reduceOnly: Boolean(command.reduceOnly),
    });

    level.totalQty = new Decimal(level.totalQty || "0")
      .plus(remainingQty)
      .toString();
  } else {
    finalStatus = executedQty.gt(0) ? "PARTIALLY_FILLED" : "CANCELLED";
  }

  reconcileTakerBalancesAndFees(ctx, fills, restingMarginKept);

  const initialMargin = expectedLockedMargin.toString();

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
    lockedMargin: restingMarginKept.toString(),
    status: finalStatus === "CANCELLED" ? "CANCELLED" : "OPEN",
  };

  const takerUpdateMsg: UserOrderUpdatePayload = {
    eventType: "ORDER_UPDATE",
    orderId,
    status: finalStatus,
    executeQty: executedQtyStr,
    remaningQty: remainingQtyStr,
  };
  publishChannelMessage(
    redisPubChannels.user(userId),
    JSON.stringify(takerUpdateMsg),
    "taker order update",
  );

  dbEvents.push({
    eventType: "ORDER_ACCEPTED",
    payload: orderAcceptedPayload,
  });

  if (shouldRestGtc) {
    MirrorOpenOrder({
      ...orderAcceptedPayload,
      filledQty: executedQtyStr,
      status: executedQty.gt(0) ? "PARTIALLY_FILLED" : "OPEN",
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
    if (book.symbol) {
      publishChannelMessage(
        redisPubChannels.trades(book.symbol),
        tradePayload,
        "trades by symbol",
      );
    }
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
