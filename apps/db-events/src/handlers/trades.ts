import { prisma } from "db";
import type * as Payloads from "common";

export async function handleTradeExecuted(
  payload: Payloads.TradeExecutedPayload,
): Promise<void> {
  const { takerOrderId, takerUserId, marketId, fills } = payload;

  if (!fills || fills.length === 0) {
    return;
  }

  // Sum filled qty per orderId up front so multi-fill sweeps update each order once.
  const fillIncrements = new Map<string, number>();
  let totalTakerFillQty = 0;

  for (const fill of fills) {
    const fillQtyNum = parseFloat(fill.qty);

    if (!Number.isFinite(fillQtyNum) || fillQtyNum <= 0) {
      throw new Error(`invaild fill quantity :${fill.qty}`);
    }

    totalTakerFillQty += fillQtyNum;
    fillIncrements.set(
      fill.makerOrderId,
      (fillIncrements.get(fill.makerOrderId) ?? 0) + fillQtyNum,
    );
  }
  fillIncrements.set(
    takerOrderId,
    (fillIncrements.get(takerOrderId) ?? 0) + totalTakerFillQty,
  );

  await prisma.$transaction(async (tx) => {
    await tx.fill.createMany({
      data: fills.map((fill) => ({
        marketId,
        price: fill.price,
        qty: fill.qty,
        maker_id: fill.makerUserId,
        taker_id: takerUserId,
        maker_order_id: fill.makerOrderId,
        taker_order_id: takerOrderId,
        makerFee: fill.makerFee ?? "0",
        takerFee: fill.takerFee ?? "0",
      })),
    });

    const orderIds = Array.from(fillIncrements.keys());
    const orders = await tx.order.findMany({
      where: { id: { in: orderIds } },
    });

    const orderMap = new Map(orders.map((o) => [o.id, o]));
    for (const id of orderIds) {
      if (!orderMap.has(id)) {
        throw new Error(`Order ${id} not found for fill update`);
      }
    }

    await Promise.all(
      orders.map((order) => {
        const addedQty = fillIncrements.get(order.id) ?? 0;
        const updatedFilledQty = Number(order.filledQty) + addedQty;
        const isFullfilled = updatedFilledQty >= Number(order.qty);

        return tx.order.update({
          where: { id: order.id },
          data: {
            filledQty: updatedFilledQty.toString(),
            status: isFullfilled ? "FILLED" : "PARTIALLY_FILLED",
          },
        });
      }),
    );
  });
}
