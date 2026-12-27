import type * as Payloads from "common/db-events";
import type { Prisma } from "db";

export async function handleWalletUpdate(
  tx: Prisma.TransactionClient,
  payload: Payloads.WalletTransactionPayload,
): Promise<void> {
  const { userId, amountAvail, amountLocked } = payload;

  await tx.wallet.upsert({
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
