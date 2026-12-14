import { prisma } from "db";
import type * as Payloads from "common";

export async function handleWalletUpdate(
  payload: Payloads.WalletTransactionPayload,
): Promise<void> {
  const { userId, amountAvail, amountLocked } = payload;

  await prisma.wallet.upsert({
    where: { userId },
    update: {
      amountAvail: String(amountAvail),
      amountLocked: String(amountLocked),
    },
    create: {
      userId,
      amountAvail: String(amountAvail),
      amountLocked: String(amountLocked),
    },
  });
}
