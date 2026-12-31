import { safeDecimal } from "common/decimal";
import type * as Payloads from "common/db-events";
import type { Prisma } from "db";

async function closeUserPositionsAndOrders(
  tx: Prisma.TransactionClient,
  userId: string,
  marketId: string,
): Promise<void> {
  await tx.position.updateMany({
    where: { userId, marketId },
    data: {
      size: "0",
      liquidationPrice: null,
    },
  });

  await tx.order.updateMany({
    where: {
      userId,
      marketId,
      status: {
        in: ["OPEN", "PARTIALLY_FILLED"],
      },
    },
    data: {
      status: "CANCELLED",
      lockedMargin: "0",
    },
  });
}

export async function handlePositionUpdated(
  tx: Prisma.TransactionClient,
  payload: Payloads.PositionUpdatePayload,
): Promise<void> {
  const { userId, marketId, size, entryPrice, leverage, liquidationPrice } =
    payload;
  const parsedLeverage = safeDecimal(leverage);
  const safeLeverage = parsedLeverage?.gte(0) ? parsedLeverage.toString() : "0";

  await tx.position.upsert({
    where: {
      userId_marketId: {
        userId,
        marketId,
      },
    },
    update: {
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: safeLeverage,
      liquidationPrice: liquidationPrice ?? null,
    },
    create: {
      userId,
      marketId,
      size: String(size ?? "0"),
      entryPrice: String(entryPrice ?? "0"),
      leverage: safeLeverage,
      liquidationPrice: liquidationPrice ?? null,
    },
  });
}

export async function handlePositionLiquidated(
  tx: Prisma.TransactionClient,
  payload: Payloads.PositionLiquidatedPayload,
): Promise<void> {
  const { marketId, userId } = payload;
  await closeUserPositionsAndOrders(tx, userId, marketId);
  console.log(`[db-worker] Closed liquidated position & orders: ${userId}:${marketId}`);
}

export async function handlePositionBankrupt(
  tx: Prisma.TransactionClient,
  payload: Payloads.PositionBankruptPayload,
): Promise<void> {
  const { marketId, userId } = payload;
  await closeUserPositionsAndOrders(tx, userId, marketId);
  console.log(`[db-worker] Closed bankrupt position & orders: ${userId}:${marketId}`);
}
