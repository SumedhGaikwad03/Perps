import Decimal from "decimal.js";
import { prisma } from "db";
import { INSURANCE_FUND_USER_ID } from "../config";
import { getOrCreateBalance, hasBalance, setBalance } from "../state";
import { flushDirtyBalances } from "../streams/publisher";
import type { DbEventEntry } from "../types";
import { safeDecimal } from "../utils/decimal";

/**
 * Ensures the exchange insurance fund account exists in Postgres, RAM, and Redis on startup,
 * even when booting from a Redis snapshot instead of hydrate.ts.
 */
export async function ensureInsuranceFundAccount(): Promise<void> {
  const existing = await prisma.user.findUnique({
    where: { id: INSURANCE_FUND_USER_ID },
    include: { wallet: true },
  });

  if (!existing) {
    // User + wallet rows are required in Postgres so WALLET_UPDATE events satisfy foreign keys.
    const dummyPassword = await Bun.password.hash("ExchangeInsuranceReserve123!");
    await prisma.user.create({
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
    });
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

/**
 * Credits trading fees or liquidation surplus to the insurance fund and returns DB events to flush.
 */
export function creditInsuranceFund(amount: Decimal.Value): DbEventEntry[] {
  const dAmount = safeDecimal(amount);
  if (!dAmount || dAmount.lte(0)) return [];

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  const newAvail = new Decimal(bal.available_bal || "0")
    .plus(dAmount)
    .toString();

  setBalance(INSURANCE_FUND_USER_ID, {
    available_bal: newAvail,
    locked_bal: bal.locked_bal,
  });

  return [
    {
      eventType: "WALLET_UPDATE",
      payload: {
        userId: INSURANCE_FUND_USER_ID,
        amountAvail: newAvail,
        amountLocked: bal.locked_bal,
      },
    },
  ];
}

/**
 * Draws from the insurance fund in RAM to cover bad debt (clamped >= 0) and queues WALLET_UPDATE in dbEvents.
 * Returns the actual amount covered synchronously.
 */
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
  const newAvail = dAvail.minus(dCovered).toString();

  setBalance(INSURANCE_FUND_USER_ID, {
    available_bal: newAvail,
    locked_bal: bal.locked_bal,
  });

  dbEvents.push({
    eventType: "WALLET_UPDATE",
    payload: {
      userId: INSURANCE_FUND_USER_ID,
      amountAvail: newAvail,
      amountLocked: bal.locked_bal,
    },
  });

  return dCovered;
}
