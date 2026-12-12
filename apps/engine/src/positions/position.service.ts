import {
  getPosition,
  setPosition,
  deletePosition,
  getOrCreateBalance,
  setBalance,
} from "../state";
import { DefaultMrr } from "../config";
import { publisher } from "../streams/publisher";
import { calculateRealizedPnl } from "./pnl";
import Decimal from "decimal.js";
import type { DbEventEntry, Position } from "../types";

// use the same DefaultMrr as liquidation sweep so entry liq price matches actual liquidation trigger bro
export function computeLiquidationPrice(
  side: "LONG" | "SHORT",
  entryPrice: number | string,
  leverage: number | string
): string | null {
  const entry = Number(entryPrice);
  const lev = Number(leverage);
  const mmr = DefaultMrr;
  if (entry <= 0 || lev <= 0) return null;
  const liq = side === "LONG"
    ? Math.max(0, entry * (1 - 1 / lev + mmr))
    : entry * (1 + 1 / lev - mmr);
  return liq.toFixed(2);
}
// whenever pos.margin changes we have to recalc leverage, liq price, ram state, and db event together so nothing goes stale bro
export async function applyPositionMarginChange(
  posKey: string,
  pos: Position,
  newMargin: number,
  markPrice?: number,
  dbEvents?: DbEventEntry[],
): Promise<Position> {
  const safeMargin = Math.max(newMargin, 0);
  const qty = parseFloat(pos.qty);
  // use markPrice if passed (like during funding), otherwise fallback to entryPrice
  const refPrice = markPrice && markPrice > 0 ? markPrice : parseFloat(pos.entryPrice);
  const notional = qty * refPrice;

  pos.margin = safeMargin.toString();

  // if margin drops then effective leverage goes up and liq price moves closer bro
  if (safeMargin > 0 && notional > 0) {
    const newLeverage = (notional / safeMargin).toFixed(2);
    pos.leverage = newLeverage;
    pos.liquidationPrice = computeLiquidationPrice(pos.side, pos.entryPrice, newLeverage);
  }

  setPosition(posKey, pos);

  const event: DbEventEntry = {
    eventType: "POSITION_UPDATED",
    payload: {
      userId: pos.userId,
      marketId: pos.marketId,
      size: pos.side === "LONG" ? pos.qty : `-${pos.qty}`,
      entryPrice: pos.entryPrice,
      leverage: Number(pos.leverage),
      liquidationPrice: pos.liquidationPrice,
    },
  };

  if (dbEvents) {
    // caller will flush all events together in one redis multi() batch
    dbEvents.push(event);
  } else {
    await publisher.xAdd("db-events", "*", {
      eventType: event.eventType,
      payload: JSON.stringify(event.payload),
    });
  }

  return pos;
}

// this function is used for update the position for the order
export async function updatePositionFills(
  userId: string,
  marketId: string,
  baseToken: string,
  side: "LONG" | "SHORT",
  fillQty: string,
  fillPrice: string,
  leverage: string,
) {
  // here we find the user and the market id for positions in that market here
  const posKey = `${userId}:${marketId}`;

  const existingPosition = getPosition(posKey);

  let incomingQty = parseFloat(fillQty);
  let incomingPrice = parseFloat(fillPrice);
  let incomingLeverage = parseFloat(leverage);

  if (
    incomingQty <= 0 ||
    !Number.isFinite(incomingQty) ||
    !Number.isFinite(incomingPrice) ||
    !Number.isFinite(incomingLeverage) ||
    incomingLeverage <= 0
  ) {
    throw new Error("QTY_IS_INAVILD_BRO");
  }

  // if that user does not have an position open in that market then

  // this is a brand new posotion that we have opened for the user
  if (!existingPosition || parseFloat(existingPosition.qty) === 0) {
    const margin = (
      (incomingQty * incomingPrice) /
      incomingLeverage
    ).toString();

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
  const existingQty = parseFloat(existingPosition.qty);
  const existingPrice = parseFloat(existingPosition.entryPrice);
  const existingMargin = parseFloat(existingPosition.margin);

  const dExistingQty = new Decimal(existingPosition.qty);
  const dIncomingQty = new Decimal(fillQty);
  const dExistingPrice = new Decimal(existingPosition.entryPrice);
  const dIncomingPrice = new Decimal(fillPrice);
  const dExistingMargin = new Decimal(existingPosition.margin);
  const dIncomingLeverage = new Decimal(leverage);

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

  const closedQty = Decimal.min(dExistingQty, dIncomingQty);
  const marginReduction = closedQty.dividedBy(dExistingQty).times(dExistingMargin).toNumber();

  const realisedPnl = calculateRealizedPnl(
    existingPosition.side,
    existingPrice,
    incomingPrice,
    closedQty.toNumber(),
  );

  const userBal = getOrCreateBalance(userId);

  const newBalance = Math.max(
    0,
    parseFloat(userBal.available_bal) + marginReduction + realisedPnl,
  );

  setBalance(userId, {
    available_bal: newBalance.toString(),
    locked_bal: userBal.locked_bal,
  });

  await publisher.xAdd("db-events", "*", {
    eventType: "WALLET_UPDATE",
    payload: JSON.stringify({
      userId,
      amountAvail: newBalance.toString(),
      amountLocked: userBal.locked_bal.toString(),
    }),
  });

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
    const remaingMargin = Decimal.max(0, dExistingMargin.minus(marginReduction));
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
