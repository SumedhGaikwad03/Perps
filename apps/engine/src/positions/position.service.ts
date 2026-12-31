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
  const entryPriceDecimal = safeDecimal(entryPrice);
  const leverageDecimal = safeDecimal(leverage);
  if (
    !entryPriceDecimal ||
    !leverageDecimal ||
    entryPriceDecimal.lte(0) ||
    leverageDecimal.lte(0)
  ) {
    return null;
  }
  const inverseLeverage = new Decimal(1).dividedBy(leverageDecimal);
  const liquidationFactor =
    side === "LONG"
      ? new Decimal(1).minus(inverseLeverage).plus(DefaultMrr)
      : new Decimal(1).plus(inverseLeverage).minus(DefaultMrr);
  const liquidationPrice = Decimal.max(
    0,
    entryPriceDecimal.times(liquidationFactor),
  );
  return liquidationPrice.toFixed(2);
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
        leverage: position.leverage,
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
        leverage: "0",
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
  const clampedMargin = clampZero(toDecimalOrZero(newMargin));
  const positionQty = toDecimalOrZero(pos.qty);
  const parsedMarkPrice = safeDecimal(markPrice);
  const referencePrice = parsedMarkPrice?.gt(0)
    ? parsedMarkPrice
    : toDecimalOrZero(pos.entryPrice);
  const notionalValue = positionQty.times(referencePrice);

  pos.margin = clampedMargin.toString();

  if (clampedMargin.gt(0) && notionalValue.gt(0)) {
    const newLeverage = notionalValue.dividedBy(clampedMargin).toFixed(2);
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

  const incomingQty = safeDecimal(fillQty);
  const incomingPrice = safeDecimal(fillPrice);
  const incomingLeverage = safeDecimal(leverage);

  if (
    !incomingQty ||
    !incomingPrice ||
    !incomingLeverage ||
    incomingQty.lte(0) ||
    incomingLeverage.lte(0)
  ) {
    throw new Error("INVALID_POSITION_FILL_PARAMS");
  }

  const existingQtyCheck = existingPosition
    ? safeDecimal(existingPosition.qty)
    : null;
  if (!existingPosition || !existingQtyCheck || existingQtyCheck.isZero()) {
    const margin = incomingQty
      .times(incomingPrice)
      .dividedBy(incomingLeverage)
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

  const existingQty = new Decimal(existingPosition.qty);
  const existingPrice = new Decimal(existingPosition.entryPrice);
  const existingMargin = new Decimal(existingPosition.margin);

  if (existingPosition.side === side) {
    const newQty = existingQty.plus(incomingQty);
    const avgEntryPrice = existingQty
      .times(existingPrice)
      .plus(incomingQty.times(incomingPrice))
      .dividedBy(newQty);
    const addedMargin = incomingQty
      .times(incomingPrice)
      .dividedBy(incomingLeverage);
    const totalNewMargin = existingMargin.plus(addedMargin);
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

  const closedQty = Decimal.min(existingQty, incomingQty);
  const marginReduction = closedQty
    .dividedBy(existingQty)
    .times(existingMargin);

  const realizedPnl = calculateRealizedPnl(
    existingPosition.side,
    existingPrice,
    incomingPrice,
    closedQty,
  );

  adjustBalance(
    userId,
    { availDelta: marginReduction.plus(realizedPnl) },
    dbEvents,
  );

  if (incomingQty.gte(existingQty)) {
    deletePosition(posKey);

    const leftOverQty = incomingQty.minus(existingQty);
    if (leftOverQty.gt(0)) {
      const leftOverMargin = leftOverQty
        .times(incomingPrice)
        .dividedBy(incomingLeverage);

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
    const remainingQty = existingQty.minus(incomingQty);
    const remainingMargin = Decimal.max(
      0,
      existingMargin.minus(marginReduction),
    );
    const remainingNotionalValue = remainingQty.times(existingPrice);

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
