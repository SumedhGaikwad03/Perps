import { Decimal, safeDecimal } from "common/decimal";
import type { Tradefill } from "common/trading";

export interface CandidateFillRow {
  id: string;
  marketId: string;
  price: string;
  qty: string;
  maker_id: string;
  taker_id: string;
  maker_order_id: string;
  taker_order_id: string;
  makerFee: string;
  takerFee: string;
}

export interface OrderFillUpdate {
  id: string;
  filledQty: string;
  status: "FILLED" | "PARTIALLY_FILLED";
}

// build deterministic Fill ids so retries after crash before xAck stay idempotent
export function buildCandidateFills(
  marketId: string,
  takerUserId: string,
  takerOrderId: string,
  fills: ReadonlyArray<Tradefill>,
): CandidateFillRow[] {
  return fills.map((fill, idx) => {
    const dQty = safeDecimal(fill.qty);
    const dPrice = safeDecimal(fill.price);
    if (!dQty || dQty.lte(0) || !dPrice || dPrice.lte(0)) {
      throw new Error(`Invalid fill price/qty on ${takerOrderId}: ${fill.qty}`);
    }

    return {
      id: `${takerOrderId}:${fill.makerOrderId}:${idx}`,
      marketId,
      price: fill.price,
      qty: fill.qty,
      maker_id: fill.makerUserId,
      taker_id: takerUserId,
      maker_order_id: fill.makerOrderId,
      taker_order_id: takerOrderId,
      makerFee: fill.makerFee ?? "0",
      takerFee: fill.takerFee ?? "0",
    };
  });
}

export function filterNewTradeFills(
  candidates: ReadonlyArray<CandidateFillRow>,
  existingIds: ReadonlySet<string>,
): CandidateFillRow[] {
  return candidates.filter((fill) => !existingIds.has(fill.id));
}

// sum new fills per order in Decimal so multi-fill sweeps never suffer float drift
export function planOrderFillUpdates(
  orders: ReadonlyArray<{ id: string; qty: string; filledQty: string }>,
  newFills: ReadonlyArray<CandidateFillRow>,
): OrderFillUpdate[] {
  const increments = new Map<string, Decimal>();

  for (const fill of newFills) {
    const dQty = safeDecimal(fill.qty);
    if (!dQty || dQty.lte(0)) {
      throw new Error(`Invalid new fill quantity: ${fill.qty}`);
    }

    increments.set(
      fill.maker_order_id,
      (increments.get(fill.maker_order_id) ?? new Decimal(0)).plus(dQty),
    );
    increments.set(
      fill.taker_order_id,
      (increments.get(fill.taker_order_id) ?? new Decimal(0)).plus(dQty),
    );
  }

  const orderMap = new Map(orders.map((o) => [o.id, o]));
  for (const id of increments.keys()) {
    if (!orderMap.has(id)) {
      throw new Error(`Order ${id} not found for fill update`);
    }
  }

  const updates: OrderFillUpdate[] = [];
  for (const order of orders) {
    const dAdded = increments.get(order.id);
    if (!dAdded || dAdded.lte(0)) continue;

    const dPrevFilled = safeDecimal(order.filledQty) ?? new Decimal(0);
    const dOrderQty = safeDecimal(order.qty) ?? new Decimal(0);
    const dUpdatedFilled = dPrevFilled.plus(dAdded);
    const isFulfilled = dUpdatedFilled.gte(dOrderQty);

    updates.push({
      id: order.id,
      filledQty: dUpdatedFilled.toString(),
      status: isFulfilled ? "FILLED" : "PARTIALLY_FILLED",
    });
  }

  return updates;
}
