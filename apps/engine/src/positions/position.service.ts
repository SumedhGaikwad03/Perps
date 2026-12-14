import {
  adjustBalance,
  getPosition,
  setPosition,
  deletePosition,
} from "../state";
import { DefaultMrr } from "../config";
import { calculateRealizedPnl } from "./pnl";
import Decimal from "decimal.js";
import type { DbEventEntry, Position } from "../types";
import { clampZero, safeDecimal, toDecimalOrZero } from "../utils/decimal";

// use the same DefaultMrr as liquidation sweep so entry liq price matches actual liquidation trigger bro
export function computeLiquidationPrice(
  side: "LONG" | "SHORT",
  entryPrice: Decimal.Value,
  leverage: Decimal.Value,
): string | null {
  const dEntry = safeDecimal(entryPrice);
  const dLev = safeDecimal(leverage);
  if (!dEntry || !dLev || dEntry.lte(0) || dLev.lte(0)) return null;
  const dInvLev = new Decimal(1).dividedBy(dLev);
  const dFactor =
    side === "LONG"
      ? new Decimal(1).minus(dInvLev).plus(DefaultMrr)
      : new Decimal(1).plus(dInvLev).minus(DefaultMrr);
  const dLiq = Decimal.max(0, dEntry.times(dFactor));
  return dLiq.toFixed(2);
}
// Formats and appends a POSITION_UPDATED DB event matching the current in-memory position (or closed zero-size state).
export function pushPositionUpdatedEvent(
  userId: string,
  marketId: string,
  position: Position | undefined,
  dbEvents: DbEventEntry[],
): void {
  const payload = position
    ? {
        userId,
        marketId,
        size: position.side === "LONG" ? position.qty : `-${position.qty}`,
        entryPrice: position.entryPrice,
        leverage: Number(position.leverage),
        liquidationPrice: computeLiquidationPrice(
          position.side,
          position.entryPrice,
          position.leverage,
        ),
      }
    : {
        userId,
        marketId,
        size: "0",
        entryPrice: "0",
        leverage: 0,
        liquidationPrice: null,
      };

  dbEvents.push({
    eventType: "POSITION_UPDATED",
    payload,
  });
}

// whenever pos.margin changes we have to recalc leverage, liq price, ram state, and queue db event synchronously
export function applyPositionMarginChange(
  posKey: string,
  pos: Position,
  newMargin: Decimal.Value,
  markPrice: Decimal.Value | undefined,
  dbEvents: DbEventEntry[],
): Position {
  const dSafeMargin = clampZero(toDecimalOrZero(newMargin));
  const dQty = toDecimalOrZero(pos.qty);
  // use markPrice if passed (like during funding), otherwise fallback to entryPrice
  const dMark = safeDecimal(markPrice);
  const dRefPrice = dMark && dMark.gt(0) ? dMark : toDecimalOrZero(pos.entryPrice);
  const dNotional = dQty.times(dRefPrice);

  pos.margin = dSafeMargin.toString();

  // if margin drops then effective leverage goes up and liq price moves closer bro
  if (dSafeMargin.gt(0) && dNotional.gt(0)) {
    const newLeverage = dNotional.dividedBy(dSafeMargin).toFixed(2);
    pos.leverage = newLeverage;
    pos.liquidationPrice = computeLiquidationPrice(pos.side, pos.entryPrice, newLeverage);
  }

  setPosition(posKey, pos);

  pushPositionUpdatedEvent(pos.userId, pos.marketId, pos, dbEvents);

  return pos;
}

// update user position in RAM for a fill and push any realized balance update into dbEvents (zero Redis I/O inside loops)
export function updatePositionFills(
  userId: string,
  marketId: string,
  baseToken: string,
  side: "LONG" | "SHORT",
  fillQty: string,
  fillPrice: string,
  leverage: string,
  dbEvents: DbEventEntry[],
): void {
  // here we find the user and the market id for positions in that market here
  const posKey = `${userId}:${marketId}`;

  const existingPosition = getPosition(posKey);

  const dIncomingQty = safeDecimal(fillQty);
  const dIncomingPrice = safeDecimal(fillPrice);
  const dIncomingLeverage = safeDecimal(leverage);

  if (
    !dIncomingQty ||
    !dIncomingPrice ||
    !dIncomingLeverage ||
    dIncomingQty.lte(0) ||
    dIncomingLeverage.lte(0)
  ) {
    throw new Error("QTY_IS_INAVILD_BRO");
  }

  // if that user does not have an position open in that market then

  // this is a brand new posotion that we have opened for the user
  const dExistingQtyCheck = existingPosition ? safeDecimal(existingPosition.qty) : null;
  if (!existingPosition || !dExistingQtyCheck || dExistingQtyCheck.isZero()) {
    const margin = dIncomingQty
      .times(dIncomingPrice)
      .dividedBy(dIncomingLeverage)
      .toString();

    setPosition(posKey, {
      userId,
      marketId,
      baseToken,
      side,
      qty: fillQty,
      entryPrice: fillPrice,
      margin: margin,
      leverage: leverage,
      liquidationPrice: computeLiquidationPrice(side, fillPrice, leverage),
    });

    return;
  }

  // the postion that exists in the market
  const dExistingQty = new Decimal(existingPosition.qty);
  const dExistingPrice = new Decimal(existingPosition.entryPrice);
  const dExistingMargin = new Decimal(existingPosition.margin);

  // now we either add into the postion or deleverage the postion

  if (existingPosition.side === side) {
    // we double down on the existing postion
    const newQty = dExistingQty.plus(dIncomingQty);
    const avgEntryPrice = dExistingQty
      .times(dExistingPrice)
      .plus(dIncomingQty.times(dIncomingPrice))
      .dividedBy(newQty);
    const addedMargin = dIncomingQty.times(dIncomingPrice).dividedBy(dIncomingLeverage);
    const totalNewMargin = dExistingMargin.plus(addedMargin);
    const totalNotionalValue = newQty.times(avgEntryPrice);

    const blendedLeverage = totalNotionalValue.dividedBy(totalNewMargin);

    const blendedLevStr = blendedLeverage.toFixed(2);
    setPosition(posKey, {
      ...existingPosition,
      qty: newQty.toString(),
      entryPrice: avgEntryPrice.toString(),
      margin: totalNewMargin.toString(),
      leverage: blendedLevStr,
      liquidationPrice: computeLiquidationPrice(existingPosition.side, avgEntryPrice.toString(), blendedLevStr),
    });
    return;
  }

  // now the pipeline for handing the opposing side of orders

  const dClosedQty = Decimal.min(dExistingQty, dIncomingQty);
  const dMarginReduction = dClosedQty.dividedBy(dExistingQty).times(dExistingMargin);

  const dRealisedPnl = calculateRealizedPnl(
    existingPosition.side,
    dExistingPrice,
    dIncomingPrice,
    dClosedQty,
  );

  adjustBalance(
    userId,
    { availDelta: dMarginReduction.plus(dRealisedPnl) },
    dbEvents,
  );

  // state mutation for positions using exact Decimal math
  if (dIncomingQty.gte(dExistingQty)) {
    deletePosition(posKey); // delete the current position

    const leftOverQty = dIncomingQty.minus(dExistingQty);

    if (leftOverQty.gt(0)) {
      const leftOverMargin = leftOverQty.times(dIncomingPrice).dividedBy(dIncomingLeverage);

      setPosition(posKey, {
        userId,
        marketId,
        baseToken,
        side,
        qty: leftOverQty.toString(),
        margin: leftOverMargin.toString(),
        leverage,
        entryPrice: fillPrice,
        liquidationPrice: computeLiquidationPrice(side, fillPrice, leverage),
      });
    }
  } else {
    // opposing side partial fill
    const remainingQty = dExistingQty.minus(dIncomingQty);
    const remaingMargin = Decimal.max(0, dExistingMargin.minus(dMarginReduction));
    const remainigNotionalValue = remainingQty.times(dExistingPrice);

    const currentLeverage = 
    
    remaingMargin.gt(0) ? remainigNotionalValue.dividedBy(remaingMargin) : new Decimal(0);

    const currentLevStr = currentLeverage.toFixed(2);
    setPosition(posKey, {
      ...existingPosition,
      qty: remainingQty.toString(),
      margin: remaingMargin.toString(),
      leverage: currentLevStr,
      liquidationPrice: computeLiquidationPrice(existingPosition.side, existingPosition.entryPrice, currentLevStr),
    });
  }
}
