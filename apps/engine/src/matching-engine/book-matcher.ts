import Decimal from "decimal.js";
import {
  redisPubChannels,
  type UserOrderCancelledPayload,
  type UserOrderUpdatePayload,
} from "common";
import {
  DeleteMirrordOpenOrder,
  MirrorOpenOrder,
  deleteBookPriceLevel,
  getBalance,
  setBalance,
} from "../state";
import { publisher } from "../streams/publisher";
import { clampZero, toDecimalOrZero } from "../utils/decimal";
import type { MatchedFill, MatchingRunContext } from "./types";

// Matches taker quantity against crossing opposing levels with Cancel-Maker STP.
export function matchAgainstBook(
  ctx: MatchingRunContext,
  sortedPrices: string[],
  canCrossBook: boolean,
): { fills: MatchedFill[]; dRemainingQty: Decimal } {
  const { command, book, isBid, opposingSide, dQty, numPrice, dbEvents } = ctx;
  const { userId, marketId, orderType } = command;
  const opposingBook = isBid ? book.asks : book.bids;

  const fills: MatchedFill[] = [];
  let dRemainingQty = dQty;

  if (!canCrossBook) {
    return { fills, dRemainingQty };
  }

  // Snapshot sortedPrices because deleteBookPriceLevel splices empty keys from the cached ladder.
  for (const priceKey of [...sortedPrices]) {
    if (dRemainingQty.lte(0)) break;

    const levelPrice = parseFloat(priceKey);
    if (orderType === "LIMIT") {
      if (isBid && levelPrice > numPrice) break;
      if (!isBid && levelPrice < numPrice) break;
    }

    const priceLevel = opposingBook.get(priceKey);
    if (!priceLevel) continue;

    while (priceLevel.orders.length > 0 && dRemainingQty.gt(0)) {
      const restingOrder = priceLevel.orders[0]!;
      const dRestingQty = new Decimal(restingOrder.qty);
      const dRestingFilled = new Decimal(restingOrder.filledQty || "0");
      const dRestingRemaining = Decimal.max(0, dRestingQty.minus(dRestingFilled));

      // Self-Trade Prevention (Cancel-Maker): never let an account trade against its own resting order.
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

        if (priceLevel.orders.length === 0) {
          deleteBookPriceLevel(book, opposingSide, priceKey);
        }
        continue;
      }

      const dMatchQty = Decimal.min(dRemainingQty, dRestingRemaining);
      if (dMatchQty.lte(0)) break;

      const dMakerRemainingMargin = new Decimal(restingOrder.lockedMargin || "0");
      const dMakerMarginToRelease = dRestingRemaining.gt(0)
        ? Decimal.min(
            dMakerRemainingMargin,
            dMatchQty.dividedBy(dRestingRemaining).times(dMakerRemainingMargin),
          )
        : new Decimal(0);

      fills.push({
        price: priceKey,
        qty: dMatchQty.toString(),
        makerOrderId: restingOrder.originalOrderId!,
        makerUserId: restingOrder.userId!,
        makerUserLeverage: restingOrder.leverage! || "1",
        makerMarginToRealase: dMakerMarginToRelease.toString(),
      });

      const newRestingFilled = dRestingFilled.plus(dMatchQty);
      restingOrder.filledQty = newRestingFilled.toString();
      restingOrder.lockedMargin = Decimal.max(
        0,
        dMakerRemainingMargin.minus(dMakerMarginToRelease),
      ).toString();

      dRemainingQty = dRemainingQty.minus(dMatchQty);
      priceLevel.totalQty = Decimal.max(
        0,
        new Decimal(priceLevel.totalQty).minus(dMatchQty),
      ).toString();

      const isMakerFullyFilled = newRestingFilled.gte(dRestingQty);
      const makerUpdateMsg: UserOrderUpdatePayload = {
        eventType: "ORDER_UPDATE",
        orderId: restingOrder.originalOrderId,
        status: isMakerFullyFilled ? "FILLED" : "PARTIALLY_FILLED",
        executeQty: restingOrder.filledQty,
        remaningQty: Decimal.max(0, dRestingQty.minus(newRestingFilled)).toString(),
      };
      publisher
        .publish(
          redisPubChannels.user(restingOrder.userId),
          JSON.stringify(makerUpdateMsg),
        )
        .catch((err) =>
          console.error("Error publishing maker order update:", err),
        );

      if (isMakerFullyFilled) {
        priceLevel.orders.shift();
        DeleteMirrordOpenOrder(
          restingOrder.userId,
          restingOrder.originalOrderId,
        );
      } else {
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

      if (priceLevel.orders.length === 0) {
        deleteBookPriceLevel(book, opposingSide, priceKey);
      }
    }
  }

  return { fills, dRemainingQty };
}
