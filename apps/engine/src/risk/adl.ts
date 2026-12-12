import Decimal from "decimal.js";
import type { Position } from "../types";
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
import { publisher } from "../streams/publisher";

/**
 * Auto-deleveraging (ADL) fallback when the orderbook cannot absorb a liquidated or bankrupt position.
 * Squares off remaining size directly against the highest-scoring profitable opposing traders.
 */
export async function adlPosition(
  bankruptPos: Position,
  settlementPrice: number,
): Promise<void> {
  if (!Number.isFinite(settlementPrice) || settlementPrice <= 0) return;

  let dLeftQty = new Decimal(bankruptPos.qty);
  if (dLeftQty.lte(0)) return;

  const { userId: bankruptUserId, marketId, baseToken, side: bankruptSide } = bankruptPos;
  const opposingSide: "LONG" | "SHORT" = bankruptSide === "LONG" ? "SHORT" : "LONG";

  const candidates: Array<{ pos: Position; score: number }> = [];

  for (const [, other] of getAllPositions()) {
    if (
      other.marketId !== marketId ||
      other.side === bankruptSide ||
      other.userId === bankruptUserId
    ) {
      continue;
    }

    const otherQty = parseFloat(other.qty);
    if (!Number.isFinite(otherQty) || otherQty <= 0) continue;

    const pnl = calculateUnrealizedPnl(
      other.side,
      parseFloat(other.entryPrice),
      settlementPrice,
      otherQty,
    );

    // Floor margin at 1e-8 to prevent division by zero.
    const margin = Math.max(parseFloat(other.margin || "0"), 1e-8);
    const lev = parseFloat(other.leverage || "1");
    const score = (pnl / margin) * lev;

    candidates.push({ pos: other, score });
  }

  // Deleverage highest profit and leverage traders first.
  candidates.sort((a, b) => b.score - a.score);

  const settlePriceStr = settlementPrice.toString();

  for (const { pos: target } of candidates) {
    if (dLeftQty.lte(0)) break;

    const dTargetQty = new Decimal(target.qty);
    const dMatchQty = Decimal.min(dLeftQty, dTargetQty);
    if (dMatchQty.lte(0)) continue;

    const matchQtyStr = dMatchQty.toString();

    // Close the bankrupt user's side (opposingSide reduces the position).
    await updatePositionFills(
      bankruptUserId,
      marketId,
      baseToken,
      opposingSide,
      matchQtyStr,
      settlePriceStr,
      "1",
    );

    // Reduce the counterparty's position by the exact same qty at settlement price.
    await updatePositionFills(
      target.userId,
      marketId,
      baseToken,
      bankruptSide,
      matchQtyStr,
      settlePriceStr,
      "1",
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

    await publisher.xAdd("db-events", "*", {
      eventType: "POSITION_UPDATED",
      payload: JSON.stringify(targetPayload),
    });

    publishUserSnapshot(target.userId);

    dLeftQty = dLeftQty.minus(dMatchQty);
  }

  // Safety fallback if no opposing position existed in memory.
  if (dLeftQty.gt(0)) {
    deletePosition(`${bankruptUserId}:${marketId}`);
  }
}
