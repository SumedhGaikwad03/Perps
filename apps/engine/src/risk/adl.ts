import { Decimal, safeDecimal, toDecimalOrZero } from "common";
import { executeReverseCloseOrder } from "../orders/exit-position.service";
import { calculateUnrealizedPnl } from "../positions/pnl";
import {
  pushPositionUpdatedEvent,
  updatePositionFills,
} from "../positions/position.service";
import {
  deletePosition,
  getAllPositions,
  getPosition,
} from "../state/positions";
import { publishUserSnapshot } from "../state/userSnapshot";
import type { DbEventEntry, Position } from "../types";

// auto-deleveraging fallback when the orderbook cant absorb a liquidated or bankrupt position
export function adlPosition(
  bankruptPos: Position,
  settlementPrice: Decimal.Value,
  dbEvents: DbEventEntry[],
): void {
  const dSettlementPrice = safeDecimal(settlementPrice);
  if (!dSettlementPrice || dSettlementPrice.lte(0)) return;

  let dLeftQty = toDecimalOrZero(bankruptPos.qty);
  if (dLeftQty.lte(0)) return;

  const {
    userId: bankruptUserId,
    marketId,
    baseToken,
    side: bankruptSide,
  } = bankruptPos;
  const opposingSide: "LONG" | "SHORT" =
    bankruptSide === "LONG" ? "SHORT" : "LONG";

  const candidates: Array<{ pos: Position; score: Decimal }> = [];

  for (const [, other] of getAllPositions()) {
    if (
      other.marketId !== marketId ||
      other.side === bankruptSide ||
      other.userId === bankruptUserId
    ) {
      continue;
    }

    const dOtherQty = safeDecimal(other.qty);
    if (!dOtherQty || dOtherQty.lte(0)) continue;

    const dPnl = calculateUnrealizedPnl(
      other.side,
      other.entryPrice,
      dSettlementPrice,
      dOtherQty,
    );

    // Floor margin at 1e-8 to prevent division by zero.
    const dMargin = Decimal.max("1e-8", toDecimalOrZero(other.margin));
    const dLev = safeDecimal(other.leverage) ?? new Decimal(1);
    const dScore = dPnl.dividedBy(dMargin).times(dLev);

    candidates.push({ pos: other, score: dScore });
  }

  // Deleverage highest profit and leverage traders first.
  candidates.sort((a, b) => b.score.comparedTo(a.score));

  const settlePriceStr = dSettlementPrice.toString();

  for (const { pos: target } of candidates) {
    if (dLeftQty.lte(0)) break;

    const dTargetQty = new Decimal(target.qty);
    const dMatchQty = Decimal.min(dLeftQty, dTargetQty);
    if (dMatchQty.lte(0)) continue;

    const matchQtyStr = dMatchQty.toString();

    // Close the bankrupt user's side (opposingSide reduces the position).
    updatePositionFills(
      bankruptUserId,
      marketId,
      baseToken,
      opposingSide,
      matchQtyStr,
      settlePriceStr,
      "1",
      dbEvents,
    );

    // Reduce the counterparty's position by the exact same qty at settlement price.
    updatePositionFills(
      target.userId,
      marketId,
      baseToken,
      bankruptSide,
      matchQtyStr,
      settlePriceStr,
      "1",
      dbEvents,
    );

    const updatedTarget = getPosition(`${target.userId}:${marketId}`);
    pushPositionUpdatedEvent(
      target.userId,
      marketId,
      updatedTarget,
      dbEvents,
    );

    publishUserSnapshot(target.userId);

    dLeftQty = dLeftQty.minus(dMatchQty);
  }

  // Safety fallback if no opposing position existed in memory.
  if (dLeftQty.gt(0)) {
    deletePosition(`${bankruptUserId}:${marketId}`);
  }
}

// tries closing the insolvent position via reverse IOC order first, then falls back to ADL on any leftover size
export async function forceCloseOrAdlPosition(params: {
  userId: string;
  marketId: string;
  posKey: string;
  orderId?: string;
  qty: string;
  limitPrice: string;
  adlPrice: Decimal.Value;
  dbEvents: DbEventEntry[];
}): Promise<void> {
  const {
    userId,
    marketId,
    posKey,
    orderId,
    qty,
    limitPrice,
    adlPrice,
    dbEvents,
  } = params;

  await executeReverseCloseOrder({
    userId,
    marketId,
    orderId,
    qty,
    limitPrice,
    dbEvents,
    isInternalRiskClose: true,
  });

  const remainingPosition = getPosition(posKey);
  if (remainingPosition && new Decimal(remainingPosition.qty).gt(0)) {
    adlPosition(remainingPosition, adlPrice, dbEvents);
  }
}
