import Decimal from "decimal.js";
import { prisma } from "db";
import { INSURANCE_FUND_USER_ID } from "../config";
import { getOrCreateBalance, hasBalance, setBalance } from "../state";
import { publisher } from "../streams/publisher";
import type { DbEventEntry } from "../types";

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
}

/**
 * Returns the current available balance of the exchange insurance fund.
 */
export function getInsuranceFundBalance(): number {
  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  return parseFloat(bal.available_bal || "0");
}

/**
 * Credits trading fees or liquidation surplus to the insurance fund and returns DB events to flush.
 */
export function creditInsuranceFund(amount: number): DbEventEntry[] {
  if (!Number.isFinite(amount) || amount <= 0) return [];

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  const newAvail = new Decimal(bal.available_bal || "0")
    .plus(amount)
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
 * Draws from the insurance fund to cover bad debt, clamped so the reserve never goes negative.
 * Returns the actual amount covered.
 */
export async function drawFromInsuranceFund(neededAmount: number): Promise<number> {
  if (!Number.isFinite(neededAmount) || neededAmount <= 0) return 0;

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  const dAvail = new Decimal(bal.available_bal || "0");
  if (dAvail.lte(0)) return 0;

  const dCovered = Decimal.min(dAvail, new Decimal(neededAmount));
  const newAvail = dAvail.minus(dCovered).toString();

  setBalance(INSURANCE_FUND_USER_ID, {
    available_bal: newAvail,
    locked_bal: bal.locked_bal,
  });

  await publisher.xAdd("db-events", "*", {
    eventType: "WALLET_UPDATE",
    payload: JSON.stringify({
      userId: INSURANCE_FUND_USER_ID,
      amountAvail: newAvail,
      amountLocked: bal.locked_bal,
    }),
  });

  return dCovered.toNumber();
}
