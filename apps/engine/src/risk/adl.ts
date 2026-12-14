import Decimal from "decimal.js";
import type { DbEventEntry, Position } from "../types";
import {
  getAllPositions,
  getPosition,
  deletePosition,
  publishUserSnapshot,
} from "../state";
import {
  updatePositionFills,
  calculateUnrealizedPnl,
  computeLiquidationPrice,
} from "../positions";
import { safeDecimal, toDecimalOrZero } from "../utils/decimal";

/**
 * Auto-deleveraging (ADL) fallback when the orderbook cannot absorb a liquidated or bankrupt position.
 * Updates RAM state synchronously and queues DB events into dbEvents for batched flushing.
 */
export function adlPosition(
  bankruptPos: Position,
  settlementPrice: Decimal.Value,
  dbEvents: DbEventEntry[],
): void {
  const dSettlementPrice = safeDecimal(settlementPrice);
  if (!dSettlementPrice || dSettlementPrice.lte(0)) return;

  let dLeftQty = toDecimalOrZero(bankruptPos.qty);
  if (dLeftQty.lte(0)) return;

  const { userId: bankruptUserId, marketId, baseToken, side: bankruptSide } = bankruptPos;
  const opposingSide: "LONG" | "SHORT" = bankruptSide === "LONG" ? "SHORT" : "LONG";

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
    const targetPayload = updatedTarget
      ? {
          userId: target.userId,
          marketId,
          size:
            updatedTarget.side === "LONG"
              ? updatedTarget.qty
              : `-${updatedTarget.qty}`,
          entryPrice: updatedTarget.entryPrice,
          leverage: Number(updatedTarget.leverage),
          liquidationPrice: computeLiquidationPrice(
            updatedTarget.side,
            updatedTarget.entryPrice,
            updatedTarget.leverage,
          ),
        }
      : {
          userId: target.userId,
          marketId,
          size: "0",
          entryPrice: "0",
          leverage: 0,
          liquidationPrice: null,
        };

    dbEvents.push({
      eventType: "POSITION_UPDATED",
      payload: targetPayload,
    });

    publishUserSnapshot(target.userId);

    dLeftQty = dLeftQty.minus(dMatchQty);
  }

  // Safety fallback if no opposing position existed in memory.
  if (dLeftQty.gt(0)) {
    deletePosition(`${bankruptUserId}:${marketId}`);
  }
}
