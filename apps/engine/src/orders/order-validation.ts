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
  dQty: Decimal | null,
  dPrice: Decimal | null,
  dLeverage: Decimal | null,
): OrderValidationResult {
  const { price, orderType, side } = command;

  // reject non-positive qty, missing/non-positive LIMIT price, or explicit non-positive MARKET price
  if (
    !dQty ||
    dQty.lte(0) ||
    (orderType === "LIMIT" && (!price || !dPrice || dPrice.lte(0))) ||
    (orderType === "MARKET" &&
      price !== undefined &&
      price !== "" &&
      (!dPrice || dPrice.lte(0)))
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
  if (!dLeverage || dLeverage.lte(0) || dLeverage.gt(MAX_LEVERAGE)) {
    return {
      isValid: false,
      error: "INVAILD_LEVERAGE_BRO",
      data: " ",
    };
  }

  if (book.stepSize) {
    try {
      const dStep = new Decimal(book.stepSize);
      if (dStep.gt(0)) {
        if (dQty.lt(dStep)) {
          return {
            isValid: false,
            error: "QTY_BELOW_STEP_SIZE",
            data: "",
          };
        }
        const rem = dQty.mod(dStep);
        if (
          !rem.isZero() &&
          rem.abs().gt("1e-12") &&
          dStep.minus(rem.abs()).gt("1e-12")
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

  if (orderType === "LIMIT" && price && book.tickSize && dPrice) {
    try {
      const dTick = new Decimal(book.tickSize);
      if (dTick.gt(0)) {
        const rem = dPrice.mod(dTick);
        if (
          !rem.isZero() &&
          rem.abs().gt("1e-12") &&
          dTick.minus(rem.abs()).gt("1e-12")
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
  dCurrentQty: Decimal,
  dQty: Decimal,
  side: orderSide,
): OrderValidationResult {
  if (command.reduceOnly) {
    if (!position || dCurrentQty.lte(0)) {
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

    if (dQty.gt(dCurrentQty)) {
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
  dQty: Decimal,
  dPrice: Decimal,
  dLeverage: Decimal,
): Decimal {
  return reduceOnly
    ? new Decimal(0)
    : dQty.times(dPrice).dividedBy(dLeverage);
}

// scans crossing opposing levels (skipping self-orders) so MARKET orders lock exact sweep margin even if lastTradedPrice is 0
export function estimateMarketOrderMargin(
  book: OrderBook,
  userId: string,
  side: orderSide,
  dQty: Decimal,
  dLeverage: Decimal,
): Decimal {
  const opposingSide: orderSide = side === "BID" ? "ASK" : "BID";
  const opposingBook = side === "BID" ? book.asks : book.bids;
  const sortedPrices = getSortedBookPrices(book, opposingSide);

  let dRemaining = dQty;
  let dTotalMargin = new Decimal(0);

  for (const priceKey of sortedPrices) {
    if (dRemaining.lte(0)) break;
    const level = opposingBook.get(priceKey);
    if (!level) continue;

    for (const order of level.orders) {
      if (dRemaining.lte(0)) break;
      if (order.userId === userId) continue;

      const dOrderRem = clampZero(
        toDecimalOrZero(order.qty).minus(toDecimalOrZero(order.filledQty)),
      );
      if (dOrderRem.lte(0)) continue;

      const dFillQty = Decimal.min(dRemaining, dOrderRem);
      dTotalMargin = dTotalMargin.plus(
        dFillQty.times(priceKey).dividedBy(dLeverage),
      );
      dRemaining = dRemaining.minus(dFillQty);
    }
  }

  return dTotalMargin;
}

// Reconciles locked vs actual fill spend so over-spend debits available_bal instead of leaking unbacked collateral.
export function computeTakerReconcileDeltas(
  dLockedToRelease: Decimal,
  dTotalActualSpend: Decimal,
  hasFills: boolean,
): { availDelta: Decimal; lockedDelta: Decimal } {
  if (!hasFills) {
    return {
      availDelta: dLockedToRelease,
      lockedDelta: dLockedToRelease.neg(),
    };
  }
  if (dTotalActualSpend.gt(dLockedToRelease)) {
    const dExcessSpend = dTotalActualSpend.minus(dLockedToRelease);
    return {
      availDelta: dExcessSpend.neg(),
      lockedDelta: dLockedToRelease.neg(),
    };
  }
  return {
    availDelta: dLockedToRelease.minus(dTotalActualSpend),
    lockedDelta: dLockedToRelease.neg(),
  };
}
