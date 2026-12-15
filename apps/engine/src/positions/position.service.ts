import { Decimal, clampZero, safeDecimal, toDecimalOrZero } from "common";
import { DefaultMrr } from "../config";
import { adjustBalance } from "../state/balances";
import { deletePosition, getPosition, setPosition } from "../state/positions";
import type { DbEventEntry, Position } from "../types";
import { calculateRealizedPnl } from "./pnl";

// uses the same DefaultMrr as liquidation sweep so entry liq price matches actual liquidation trigger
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

// recalculates leverage, liq price, RAM state, and queues DB event whenever pos.margin changes
export function applyPositionMarginChange(
  posKey: string,
  pos: Position,
  newMargin: Decimal.Value,
  markPrice: Decimal.Value | undefined,
  dbEvents: DbEventEntry[],
): Position {
  const dSafeMargin = clampZero(toDecimalOrZero(newMargin));
  const dQty = toDecimalOrZero(pos.qty);
  const dMark = safeDecimal(markPrice);
  const dRefPrice = dMark?.gt(0) ? dMark : toDecimalOrZero(pos.entryPrice);
  const dNotional = dQty.times(dRefPrice);

  pos.margin = dSafeMargin.toString();

  if (dSafeMargin.gt(0) && dNotional.gt(0)) {
    const newLeverage = dNotional.dividedBy(dSafeMargin).toFixed(2);
    pos.leverage = newLeverage;
    pos.liquidationPrice = computeLiquidationPrice(
      pos.side,
      pos.entryPrice,
      newLeverage,
    );
  }

  setPosition(posKey, pos);
  pushPositionUpdatedEvent(pos.userId, pos.marketId, pos, dbEvents);
  return pos;
}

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
    throw new Error("INVALID_POSITION_FILL_PARAMS");
  }

  const dExistingQtyCheck = existingPosition
    ? safeDecimal(existingPosition.qty)
    : null;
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
      margin,
      leverage,
      liquidationPrice: computeLiquidationPrice(side, fillPrice, leverage),
    });
    return;
  }

  const dExistingQty = new Decimal(existingPosition.qty);
  const dExistingPrice = new Decimal(existingPosition.entryPrice);
  const dExistingMargin = new Decimal(existingPosition.margin);

  if (existingPosition.side === side) {
    const newQty = dExistingQty.plus(dIncomingQty);
    const avgEntryPrice = dExistingQty
      .times(dExistingPrice)
      .plus(dIncomingQty.times(dIncomingPrice))
      .dividedBy(newQty);
    const addedMargin = dIncomingQty
      .times(dIncomingPrice)
      .dividedBy(dIncomingLeverage);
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
      liquidationPrice: computeLiquidationPrice(
        existingPosition.side,
        avgEntryPrice.toString(),
        blendedLevStr,
      ),
    });
    return;
  }

  const dClosedQty = Decimal.min(dExistingQty, dIncomingQty);
  const dMarginReduction = dClosedQty
    .dividedBy(dExistingQty)
    .times(dExistingMargin);

  const dRealizedPnl = calculateRealizedPnl(
    existingPosition.side,
    dExistingPrice,
    dIncomingPrice,
    dClosedQty,
  );

  adjustBalance(
    userId,
    { availDelta: dMarginReduction.plus(dRealizedPnl) },
    dbEvents,
  );

  if (dIncomingQty.gte(dExistingQty)) {
    deletePosition(posKey);

    const leftOverQty = dIncomingQty.minus(dExistingQty);
    if (leftOverQty.gt(0)) {
      const leftOverMargin = leftOverQty
        .times(dIncomingPrice)
        .dividedBy(dIncomingLeverage);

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
    const remainingQty = dExistingQty.minus(dIncomingQty);
    const remainingMargin = Decimal.max(
      0,
      dExistingMargin.minus(dMarginReduction),
    );
    const remainingNotionalValue = remainingQty.times(dExistingPrice);

    const currentLeverage = remainingMargin.gt(0)
      ? remainingNotionalValue.dividedBy(remainingMargin)
      : new Decimal(0);

    const currentLevStr = currentLeverage.toFixed(2);
    setPosition(posKey, {
      ...existingPosition,
      qty: remainingQty.toString(),
      margin: remainingMargin.toString(),
      leverage: currentLevStr,
      liquidationPrice: computeLiquidationPrice(
        existingPosition.side,
        existingPosition.entryPrice,
        currentLevStr,
      ),
    });
  }
}
