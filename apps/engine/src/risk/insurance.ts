import Decimal from "decimal.js";
import { prisma } from "db";
import { INSURANCE_FUND_USER_ID } from "../config";
import { getOrCreateBalance, hasBalance, setBalance } from "../state";
import { publisher } from "../streams/publisher";

import {type DbEventEntry } from "../types";
// basically this file manages the exchange's own reserve / insurance fund account bro
// every trade throws a tiny 0.02% cut in here, plus leftover margin from liquidations,
// we dont wait for the full liquadation but we live on the an margin of 2.5 percent margin here 
// and whenever someone goes bankrupt on funding we pull from here before cutting winners short

// make sure the exchange reserve user exists in postgres and ram on startup bro
// even if the engine booted from a redis snapshot instead of hydrate.ts
export async function ensureInsuranceFundAccount(): Promise<void> {
  const existing = await prisma.user.findUnique({
    where: { id: INSURANCE_FUND_USER_ID },
    include: { wallet: true },
  });

  if (!existing) {
    // nobody ever logs in as this account, we just need the user + wallet row in postgres
    // so WALLET_UPDATE events dont fail foreign key checks when syncing balances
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

  // if memory didnt already have it from snapshot, load from db wallet or init to 0
  if (!hasBalance(INSURANCE_FUND_USER_ID)) {
    setBalance(INSURANCE_FUND_USER_ID, {
      available_bal: existing?.wallet?.amountAvail ?? "0",
      locked_bal: existing?.wallet?.amountLocked ?? "0",
    });
  } else {
    // mirror current snapshot balance to redis so backend can read it right away for the dashboard
    const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
    setBalance(INSURANCE_FUND_USER_ID, bal);
  }
} 


// quick getter so anything in the engine can check how much money the reserve has right now
export function getInsuranceFundBalance(): number {
  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  return parseFloat(bal.available_bal || "0");
}

// add trading fees or liquidation surplus into the exchange reserve account
// cretes an array for db updates for pistgress to work upon here 
export  function creditInsuranceFund(amount: number ): DbEventEntry[] {
  if (!Number.isFinite(amount) || amount <= 0) return[];

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  // use decimal here so tiny 0.02% fees dont accumulate floating point dust over thousands of fills bro
  const newAvail = new Decimal(bal.available_bal || "0").plus(amount).toString();

  // setBalance updates both ram and redis hash user:exchange_insurance_fund:balances
  setBalance(INSURANCE_FUND_USER_ID, {
    available_bal: newAvail,
    locked_bal: bal.locked_bal,
  }); 

 return [
  {
    eventType : "WALLET_UPDATE",
    payload: {
      userId: INSURANCE_FUND_USER_ID,
      amountAvail : newAvail,
      amountLocked : bal.locked_bal,
    },
  },
 ] ;
}
   
   // this here is redundant code 



  // // also push to postgres via db-events so the reserve balance survives restarts cleanly
  // await publisher.xAdd("db-events", "*", {
  //   eventType: "WALLET_UPDATE",
  //   payload: JSON.stringify({
  //     userId: INSURANCE_FUND_USER_ID,
  //     amountAvail: newAvail,
  //     amountLocked: bal.locked_bal,
  //   }),
  // });

 
// pull from the exchange reserve to cover bad debt when a user goes insolvent
// returns however much we actually managed to cover (clamped so reserve never goes negative)
export async function drawFromInsuranceFund(neededAmount: number): Promise<number> {
  if (!Number.isFinite(neededAmount) || neededAmount <= 0) return 0;

  const bal = getOrCreateBalance(INSURANCE_FUND_USER_ID);
  const dAvail = new Decimal(bal.available_bal || "0");
  if (dAvail.lte(0)) return 0;

  // take whatever is needed or empty the reserve down to 0 at most
  const dCovered = Decimal.min(dAvail, new Decimal(neededAmount));
  const newAvail = dAvail.minus(dCovered).toString();

  // the balace here rm=amps uo auto maticalyy when we credit thr trades from the user and the taker
  // in the taker users transactions 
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
