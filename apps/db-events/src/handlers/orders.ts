import type * as Payloads from "common/db-events";
import type { Prisma } from "db";

export async function handleOrderAccepted(
  tx: Prisma.TransactionClient,
  payload: Payloads.OrderAcceptedPayload,
): Promise<void> {
  const {
    userId,
    marketId,
    orderId,
    orderType,
    price,
    qty,
    timeInForce,
    reduceOnly,
    initialMargin,
    lockedMargin,
    orderSide,
    status,
  } = payload;

  await tx.order.upsert({
    where: { id: orderId },
    update: {},
    create: {
      id: orderId,
      userId,
      marketId,
      orderType,
      orderSide,
      price,
      qty,
      timeInForce,
      reduceOnly,
      initialMargin,
      lockedMargin,
      status: status ?? "OPEN",
    },
  });

  if (process.env.DEBUG_DB_EVENTS) {
    console.log(`[db-worker] Order persisted: ${orderId}`);
  }
}

export async function handleOrderCancelled(
  tx: Prisma.TransactionClient,
  payload: Payloads.OrderCancelledPayload,
): Promise<void> {
  const { orderId } = payload;

  // updateMany is safe if the order row was never created (avoids P2025) and clears lockedMargin
  await tx.order.updateMany({
    where: { id: orderId },
    data: {
      status: "CANCELLED",
      lockedMargin: "0",
    },
  });
}
