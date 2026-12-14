import type { toEngine } from "common";
import type { OrderBook, Position } from "../types";
import Decimal from "decimal.js";

export type OrderValidationResult =
  | { isValid: true }
  | { isValid: false; error: string; data?: string };

// checks if the user has given a vaild price and quantity
export function validateOrderParams(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  book: OrderBook,
  dQty: Decimal | null,
  dPrice: Decimal | null,
  dLeverage: Decimal | null,
): OrderValidationResult {
  const { price, orderType, side } = command;

  // checks if the user has given a vaild price and quantity
  if (
    !dQty ||
    dQty.lte(0) ||
    (orderType === "LIMIT" && (!price || !dPrice || dPrice.lte(0))) ||
    (orderType === "MARKET" && price && (!dPrice || dPrice.lt(0)))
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

  if (!dLeverage || dLeverage.lte(0)) {
    return {
      isValid: false,
      error: "INVAILD_LEVERAGE_BRO",
      data: " ",
    };
  }

  if (book.stepSize) {
    try {
      const dQty = new Decimal(command.qty);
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
        if (!rem.isZero() && rem.abs().gt("1e-12") && dStep.minus(rem.abs()).gt("1e-12")) {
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

  if (orderType === "LIMIT" && price && book.tickSize) {
    try {
      const dPrice = new Decimal(price);
      const dTick = new Decimal(book.tickSize);
      if (dTick.gt(0)) {
        const rem = dPrice.mod(dTick);
        if (!rem.isZero() && rem.abs().gt("1e-12") && dTick.minus(rem.abs()).gt("1e-12")) {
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

// check if the user needs extra margin to open an trade as is he squaring down on the current postion or opening a new posistion
// lets now check the posotion before calculating reduce onlu for the user as if the user actually has an open posotion to that would
//balance the squaring off the posotions
export function validateReduceOnlyOrder(
  command: Extract<toEngine, { messageType: "CREATE_ORDER" }>,
  position: Position | undefined,
  dCurrentQty: Decimal,
  dQty: Decimal,
  side: "BID" | "ASK",
): OrderValidationResult {
  // this check if the user has passes the reduce only command that means that the user
  // has a position that he could leverage it against
  // the current opening positions
  if (command.reduceOnly) {
    // we check if the user currenlty holds an existing position here
    if (!position || dCurrentQty.lte(0)) {
      return {
        isValid: false,
        error: "NO_OPEN_POSITION_TO_REDUCE",
        data: "",
      };
    }

    // IF THE USER HAS AN OPEN POSITION THEN WE CHECK if the postion is for the oppostie of what the user is asking for

    // we check what type of reducing only posotion does it have with itself here
    // only contraing trade could work for the reduce only to work fine
    const isReducingLong = position?.side === "LONG" && side === "ASK";

    // this checks that if the posotion is short and right now the order is trying to piggyback on itself
    const isReducingShort = position?.side === "SHORT" && side === "BID";

    // this means the current position is not complementing the command that was received
    if (!isReducingLong && !isReducingShort) {
      // this means that the user does not actually have an postion that they can leverage upon here
      return {
        isValid: false,
        error: "OPEN_POSITION_MUST_BE_OPPOSING_THE_CURRENT_POS",
        data: "",
      };
    }

    // now we check the qty that is required that here
    // the amount that the user can safely de-leverage here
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

// as the user only requires margin when the is expanind the current position
// or creating a new position not closing the old one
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
