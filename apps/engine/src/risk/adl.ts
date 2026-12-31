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
  const settlementPriceDecimal = safeDecimal(settlementPrice);
  if (!settlementPriceDecimal || settlementPriceDecimal.lte(0)) return;

  let remainingQty = toDecimalOrZero(bankruptPos.qty);
  if (remainingQty.lte(0)) return;

  const {
    userId: bankruptUserId,
    marketId,
    baseToken,
    side: bankruptSide,
  } = bankruptPos;
  const opposingSide: "LONG" | "SHORT" =
    bankruptSide === "LONG" ? "SHORT" : "LONG";

  const candidates: Array<{ pos: Position; score: Decimal }> = [];

  for (const [, counterparty] of getAllPositions()) {
    if (
      counterparty.marketId !== marketId ||
      counterparty.side === bankruptSide ||
      counterparty.userId === bankruptUserId
    ) {
      continue;
    }

    const counterpartyQty = safeDecimal(counterparty.qty);
    if (!counterpartyQty || counterpartyQty.lte(0)) continue;

    const unrealizedPnl = calculateUnrealizedPnl(
      counterparty.side,
      counterparty.entryPrice,
      settlementPriceDecimal,
      counterpartyQty,
    );

    // Floor margin at 1e-8 to prevent division by zero.
    const flooredMargin = Decimal.max(
      "1e-8",
      toDecimalOrZero(counterparty.margin),
    );
    const leverageDecimal = safeDecimal(counterparty.leverage) ?? new Decimal(1);
    const adlScore = unrealizedPnl.dividedBy(flooredMargin).times(leverageDecimal);

    candidates.push({ pos: counterparty, score: adlScore });
  }

  // Deleverage highest profit and leverage traders first.
  candidates.sort((a, b) => b.score.comparedTo(a.score));

  const settlePriceStr = settlementPriceDecimal.toString();

  for (const { pos: target } of candidates) {
    if (remainingQty.lte(0)) break;

    const targetQty = new Decimal(target.qty);
    const matchQty = Decimal.min(remainingQty, targetQty);
    if (matchQty.lte(0)) continue;

    const matchQtyStr = matchQty.toString();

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

    remainingQty = remainingQty.minus(matchQty);
  }

  // Safety fallback if no opposing position existed in memory.
  if (remainingQty.gt(0)) {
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
