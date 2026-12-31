import type * as Payloads from "common/db-events";
import type { Prisma } from "db";
import {
  buildCandidateFills,
  filterNewTradeFills,
  planOrderFillUpdates,
} from "./tradePlan";

export {
  buildCandidateFills,
  filterNewTradeFills,
  planOrderFillUpdates,
  type CandidateFillRow,
  type OrderFillUpdate,
} from "./tradePlan";

export async function handleTradeExecuted(
  tx: Prisma.TransactionClient,
  payload: Payloads.TradeExecutedPayload,
): Promise<void> {
  const { takerOrderId, takerUserId, marketId, fills } = payload;

  if (!fills || fills.length === 0) {
    return;
  }

  const candidates = buildCandidateFills(
    marketId,
    takerUserId,
    takerOrderId,
    fills,
  );
  const existing = await tx.fill.findMany({
    where: { id: { in: candidates.map((candidate) => candidate.id) } },
    select: { id: true },
  });
  const existingIds = new Set(existing.map((row) => row.id));
  const newFills = filterNewTradeFills(candidates, existingIds);

  // already persisted on a prior attempt before xAck
  if (newFills.length === 0) {
    return;
  }

  await tx.fill.createMany({
    data: newFills,
    skipDuplicates: true,
  });

  const orderIds = new Set<string>();
  for (const fill of newFills) {
    orderIds.add(fill.maker_order_id);
    orderIds.add(fill.taker_order_id);
  }

  const orders = await tx.order.findMany({
    where: { id: { in: Array.from(orderIds) } },
    select: { id: true, qty: true, filledQty: true },
  });

  const updates = planOrderFillUpdates(orders, newFills).sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  // update sequentially on the single transaction client in deterministic order
  for (const orderUpdate of updates) {
    await tx.order.update({
      where: { id: orderUpdate.id },
      data: {
        filledQty: orderUpdate.filledQty,
        status: orderUpdate.status,
      },
    });
  }
}
