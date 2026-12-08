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

// this file is basically the adl fallback when the orderbook cannot take the liquidated or bankrupt postion bro
// instead of leaving exposure against thin air we square off against the winning opposite side directly
export async function adlPosition(
  bankruptPos: Position,
  settlementPrice: number,
): Promise<void> {
  if (!Number.isFinite(settlementPrice) || settlementPrice <= 0) return;

  // track how much qty is still left to close using decimal so no float drift happens
  let dLeftQty = new Decimal(bankruptPos.qty);
  if (dLeftQty.lte(0)) return;

  const { userId: bankruptUserId, marketId, baseToken, side: bankruptSide } = bankruptPos;
  const opposingSide: "LONG" | "SHORT" = bankruptSide === "LONG" ? "SHORT" : "LONG";

  // now we scan all open postions in this market to find users on the opposite side who can absorb this
  const candidates: Array<{ pos: Position; score: number }> = [];

  // the first black box is the way to skip the first item and just , we skip userid and marketId 
  // the postion in my map is defined as the {userId:maarkeid}, {then all the other data} 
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

    // calculate how much profit and leverage this user has right now for the same
    const pnl = calculateUnrealizedPnl(
      other.side,
      parseFloat(other.entryPrice),
      settlementPrice, // this is the price we have to sell it right 
      otherQty,
    );
    // we keep the 10^8 here as then the margin is never divided by zero by which the divison can never become zero 

    const margin = Math.max(parseFloat(other.margin || "0"), 1e-8);
    const lev = parseFloat(other.leverage || "1");
    // we score the most profitable trader here 
    const score = (pnl / margin) * lev;

    candidates.push({ pos: other, score });
  
  }  



  // sort highest profit and highest leverage traders first as they get deleveraged first bro
  candidates.sort((a, b) => b.score - a.score);

  const settlePriceStr = settlementPrice.toString();

  // time to pair and reduce both postions directly without touching the orderbook
  for (const { pos: target } of candidates) {
    if (dLeftQty.lte(0)) break;

    const dTargetQty = new Decimal(target.qty);
    const dMatchQty = Decimal.min(dLeftQty, dTargetQty);
    if (dMatchQty.lte(0)) continue;

    const matchQtyStr = dMatchQty.toString();

    // close the bankrupt user's side (passing opposingSide so updatePositionFills reduces it instead of adding)
    await updatePositionFills(
      bankruptUserId,
      marketId,
      baseToken,
      opposingSide,
      matchQtyStr,
      settlePriceStr,
      "1",
    );

    // now reduce the winning counterparty's postion by the exact same qty at settlePriceStr
    // techniclly this is the losing counter here 
    
    await updatePositionFills(
      target.userId,
      marketId,
      baseToken,
      bankruptSide,
      matchQtyStr,
      settlePriceStr,
      // the lev is one so its kind of an reduce inly order in the system 
      "1",
    );

    // time to sync the counterparty's updated or closed postion to postgres via db-events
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

  // fallback safety check in case literally nobody was on the opposite side in memory
  if (dLeftQty.gt(0)) {
    deletePosition(`${bankruptUserId}:${marketId}`);
  }
}
