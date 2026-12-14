import { prisma } from "db";
import type * as Payloads from "common";

export async function handleOrderAccepted(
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

  await prisma.order.upsert({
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

  console.log(`the order is persistaed as ${orderId}`);
}

export async function handleOrderCancelled(
  payload: Payloads.OrderCancelledPayload,
): Promise<void> {
  const { orderId } = payload;

  await prisma.order.update({
    where: { id: orderId },
    data: {
      status: "CANCELLED",
    },
  });
}
