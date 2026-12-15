import {
  Decimal,
  INSURANCE_FUND_USER_ID,
  safeDecimal,
} from "common";
import { Prisma, prisma } from "db";
import {
  adjustBalance,
  getOrCreateBalance,
  hasBalance,
  setBalance,
} from "../state/balances";
import { flushDirtyBalances } from "../streams/publisher";
import type { DbEventEntry } from "../types";

// makes sure our exchange insurance fund account exists in db, RAM, and redis on startup
export async function ensureInsuranceFundAccount(): Promise<void> {
  let existing = await prisma.user.findUnique({
    where: { id: INSURANCE_FUND_USER_ID },
    include: { wallet: true },
  });

  if (!existing) {
    // User + wallet rows are required in Postgres so WALLET_UPDATE events satisfy foreign keys.
    const dummyPassword = await Bun.password.hash(
      "ExchangeInsuranceReserve123!",
    );
    try {
      existing = await prisma.user.create({
        data: {
          id: INSURANCE_FUND_USER_ID,
          username: INSURANCE_FUND_USER_ID,
          password: dummyPassword,
          wallet: {
            create: {
              amountAvail: "0",
              amountLocked: "0",
            },
          },
        },
        include: { wallet: true },
      });
    } catch (err: unknown) {
      const isUniqueViolation =
        (err instanceof Prisma.PrismaClientKnownRequestError ||
          (typeof err === "object" && err !== null && "code" in err)) &&
        (err as { code?: unknown }).code === "P2002";
      if (!isUniqueViolation) throw err;

      // Re-fetch cleanly if a concurrent instance inserted the insurance user first.
      existing = await prisma.user.findUnique({
        where: { id: INSURANCE_FUND_USER_ID },
        include: { wallet: true },
      });
    }
  }

  if (!hasBalance(INSURANCE_FUND_USER_ID)) {
    setBalance(INSURANCE_FUND_USER_ID, {
      available_bal: existing?.wallet?.amountAvail ?? "0",
      locked_bal: existing?.wallet?.amountLocked ?? "0",
    });
  } else {
    // Mirror snapshot balance to Redis so the backend can read it immediately.
    const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
    setBalance(INSURANCE_FUND_USER_ID, bal);
  }
  await flushDirtyBalances();
}

// credits trading fees or liquidation leftover surplus straight to the insurance fund
export function creditInsuranceFund(amount: Decimal.Value): DbEventEntry[] {
  const dAmount = safeDecimal(amount);
  if (!dAmount || dAmount.lte(0)) return [];

  const events: DbEventEntry[] = [];
  adjustBalance(INSURANCE_FUND_USER_ID, { availDelta: dAmount }, events);
  return events;
}

// pulls money from insurance fund in RAM to cover bad debt (never goes below 0) and queues WALLET_UPDATE
export function drawFromInsuranceFund(
  neededAmount: Decimal.Value,
  dbEvents: DbEventEntry[],
): Decimal {
  const dNeeded = safeDecimal(neededAmount);
  if (!dNeeded || dNeeded.lte(0)) return new Decimal(0);

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  const dAvail = new Decimal(bal.available_bal || "0");
  if (dAvail.lte(0)) return new Decimal(0);

  const dCovered = Decimal.min(dAvail, dNeeded);
  adjustBalance(
    INSURANCE_FUND_USER_ID,
    { availDelta: dCovered.neg() },
    dbEvents,
  );

  return dCovered;
}
