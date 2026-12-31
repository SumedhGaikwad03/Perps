import {
  Decimal,
  MAX_LEVERAGE,
  clampZero,
  toDecimalOrZero,
  type orderSide,
  type toEngine,
} from "common";
import { getSortedBookPrices } from "../state/orderbooks";
import type { OrderBook, Position } from "../types";

export type OrderValidationResult =
  | { isValid: true }
  | { isValid: false; error: string; data?: string };

export function validateOrderParams(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  book: OrderBook,
  orderQty: Decimal | null,
  orderPrice: Decimal | null,
  leverage: Decimal | null,
): OrderValidationResult {
  const { price, orderType, side } = command;

  // reject non-positive qty, missing/non-positive LIMIT price, or explicit non-positive MARKET price
  if (
    !orderQty ||
    orderQty.lte(0) ||
    (orderType === "LIMIT" && (!price || !orderPrice || orderPrice.lte(0))) ||
    (orderType === "MARKET" &&
      price !== undefined &&
      price !== "" &&
      (!orderPrice || orderPrice.lte(0)))
  ) {
    return {
      isValid: false,
      error: "INVAILD_PRICE_OR_QTY",
      data: "",
    };
  }

  if (
    (orderType !== "LIMIT" && orderType !== "MARKET") ||
    (side !== "BID" && side !== "ASK")
  ) {
    return {
      isValid: false,
      error: "ORDER_TYPE_OR_SIDE_INAVILD_BROO",
      data: " ",
    };
  }

  // Keep leverage bounded to MAX_LEVERAGE (20x => 5% initial margin > 2.5% DefaultMrr).
  if (!leverage || leverage.lte(0) || leverage.gt(MAX_LEVERAGE)) {
    return {
      isValid: false,
      error: "INVAILD_LEVERAGE_BRO",
      data: " ",
    };
  }

  if (book.stepSize) {
    try {
      const stepSize = new Decimal(book.stepSize);
      if (stepSize.gt(0)) {
        if (orderQty.lt(stepSize)) {
          return {
            isValid: false,
            error: "QTY_BELOW_STEP_SIZE",
            data: "",
          };
        }
        const remainder = orderQty.mod(stepSize);
        if (
          !remainder.isZero() &&
          remainder.abs().gt("1e-12") &&
          stepSize.minus(remainder.abs()).gt("1e-12")
        ) {
          return {
            isValid: false,
            error: "QTY_NOT_MULTIPLE_OF_STEP_SIZE",
            data: "",
          };
        }
      }
    } catch {
      return {
        isValid: false,
        error: "INVAILD_PRICE_OR_QTY",
        data: "",
      };
    }
  }

  if (orderType === "LIMIT" && price && book.tickSize && orderPrice) {
    try {
      const tickSize = new Decimal(book.tickSize);
      if (tickSize.gt(0)) {
        const remainder = orderPrice.mod(tickSize);
        if (
          !remainder.isZero() &&
          remainder.abs().gt("1e-12") &&
          tickSize.minus(remainder.abs()).gt("1e-12")
        ) {
          return {
            isValid: false,
            error: "PRICE_NOT_MULTIPLE_OF_TICK_SIZE",
            data: "",
          };
        }
      }
    } catch {
      return {
        isValid: false,
        error: "INVAILD_PRICE_OR_QTY",
        data: "",
      };
    }
  }

  return { isValid: true };
}

export function validateReduceOnlyOrder(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  position: Position | undefined,
  currentPositionQty: Decimal,
  orderQty: Decimal,
  side: orderSide,
): OrderValidationResult {
  if (command.reduceOnly) {
    if (!position || currentPositionQty.lte(0)) {
      return {
        isValid: false,
        error: "NO_OPEN_POSITION_TO_REDUCE",
        data: "",
      };
    }

    const isReducingLong = position.side === "LONG" && side === "ASK";
    const isReducingShort = position.side === "SHORT" && side === "BID";

    if (!isReducingLong && !isReducingShort) {
      return {
        isValid: false,
        error: "OPEN_POSITION_MUST_BE_OPPOSING_THE_CURRENT_POS",
        data: "",
      };
    }

    if (orderQty.gt(currentPositionQty)) {
      return {
        isValid: false,
        error: "THE_REQUIRED_POSITION_AMOUNT_IS_NOT_ENOUGH",
        data: "",
      };
    }
  }

  return { isValid: true };
}

export function calculateRequiredMargin(
  reduceOnly: boolean | undefined,
  orderQty: Decimal,
  orderPrice: Decimal,
  leverage: Decimal,
): Decimal {
  return reduceOnly
    ? new Decimal(0)
    : orderQty.times(orderPrice).dividedBy(leverage);
}

// scans crossing opposing levels (skipping self-orders) so MARKET orders lock exact sweep margin even if lastTradedPrice is 0
export function estimateMarketOrderMargin(
  book: OrderBook,
  userId: string,
  side: orderSide,
  orderQty: Decimal,
  leverage: Decimal,
): Decimal {
  const opposingSide: orderSide = side === "BID" ? "ASK" : "BID";
  const opposingBook = side === "BID" ? book.asks : book.bids;
  const sortedPrices = getSortedBookPrices(book, opposingSide);

  let remainingQty = orderQty;
  let totalMargin = new Decimal(0);

  for (const priceKey of sortedPrices) {
    if (remainingQty.lte(0)) break;
    const level = opposingBook.get(priceKey);
    if (!level) continue;

    for (const restingOrder of level.orders) {
      if (remainingQty.lte(0)) break;
      if (restingOrder.userId === userId) continue;

      const restingRemainingQty = clampZero(
        toDecimalOrZero(restingOrder.qty).minus(
          toDecimalOrZero(restingOrder.filledQty),
        ),
      );
      if (restingRemainingQty.lte(0)) continue;

      const fillQty = Decimal.min(remainingQty, restingRemainingQty);
      totalMargin = totalMargin.plus(
        fillQty.times(priceKey).dividedBy(leverage),
      );
      remainingQty = remainingQty.minus(fillQty);
    }
  }

  return totalMargin;
}

// Reconciles locked vs actual fill spend so over-spend debits available_bal instead of leaking unbacked collateral.
export function computeTakerReconcileDeltas(
  lockedToRelease: Decimal,
  totalActualSpend: Decimal,
  hasFills: boolean,
): { availDelta: Decimal; lockedDelta: Decimal } {
  if (!hasFills) {
    return {
      availDelta: lockedToRelease,
      lockedDelta: lockedToRelease.neg(),
    };
  }
  if (totalActualSpend.gt(lockedToRelease)) {
    const excessSpend = totalActualSpend.minus(lockedToRelease);
    return {
      availDelta: excessSpend.neg(),
      lockedDelta: lockedToRelease.neg(),
    };
  }
  return {
    availDelta: lockedToRelease.minus(totalActualSpend),
    lockedDelta: lockedToRelease.neg(),
  };
}
