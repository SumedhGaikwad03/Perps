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
    const fillQty = safeDecimal(fill.qty);
    const fillPrice = safeDecimal(fill.price);
    if (!fillQty || fillQty.lte(0) || !fillPrice || fillPrice.lte(0)) {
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
    const fillQty = safeDecimal(fill.qty);
    if (!fillQty || fillQty.lte(0)) {
      throw new Error(`Invalid new fill quantity: ${fill.qty}`);
    }

    increments.set(
      fill.maker_order_id,
      (increments.get(fill.maker_order_id) ?? new Decimal(0)).plus(fillQty),
    );
    increments.set(
      fill.taker_order_id,
      (increments.get(fill.taker_order_id) ?? new Decimal(0)).plus(fillQty),
    );
  }

  const orderMap = new Map(orders.map((order) => [order.id, order]));
  for (const id of increments.keys()) {
    if (!orderMap.has(id)) {
      throw new Error(`Order ${id} not found for fill update`);
    }
  }

  const updates: OrderFillUpdate[] = [];
  for (const order of orders) {
    const addedFillQty = increments.get(order.id);
    if (!addedFillQty || addedFillQty.lte(0)) continue;

    const previousFilledQty = safeDecimal(order.filledQty) ?? new Decimal(0);
    const orderQty = safeDecimal(order.qty) ?? new Decimal(0);
    const updatedFilledQty = previousFilledQty.plus(addedFillQty);
    const isFulfilled = updatedFilledQty.gte(orderQty);

    updates.push({
      id: order.id,
      filledQty: updatedFilledQty.toString(),
      status: isFulfilled ? "FILLED" : "PARTIALLY_FILLED",
    });
  }

  return updates;
}
