import { prisma } from "db";
import type * as Payloads from "common";

async function closeUserPositionsAndOrders(
  userId: string,
  marketId: string,
): Promise<void> {
  await prisma.$transaction([
    prisma.position.updateMany({
      where: { userId, marketId },
      data: {
        size: "0",
        liquidationPrice: null,
      },
    }),
    prisma.order.updateMany({
      where: {
        userId,
        marketId,
        status: {
          in: ["OPEN", "PARTIALLY_FILLED"],
        },
      },
      data: {
        status: "CANCELLED",
      },
    }),
  ]);
}

export async function handlePositionUpdated(
  payload: Payloads.PositionUpdatePayload,
): Promise<void> {
  const { userId, marketId, size, entryPrice, leverage, liquidationPrice } =
    payload;

  await prisma.position.upsert({
    where: {
      userId_marketId: {
        userId,
        marketId,
      },
    },
    update: {
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: Number(leverage) || 0,
      liquidationPrice: liquidationPrice ?? null,
    },
    create: {
      userId,
      marketId,
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: Number(leverage) || 0,
      liquidationPrice: liquidationPrice ?? null,
    },
  });
}

export async function handlePositionLiquidated(
  payload: Payloads.PositionLiquidatedPayload,
): Promise<void> {
  const { marketId, userId } = payload;
  await closeUserPositionsAndOrders(userId, marketId);
  console.log("The users postions and orders are wiped out bro ");
}

export async function handlePositionBankrupt(
  payload: Payloads.PositionBankruptPayload,
): Promise<void> {
  const { marketId, userId } = payload;
  await closeUserPositionsAndOrders(userId, marketId);
  console.log("The users position is liquadated broo ");
}
