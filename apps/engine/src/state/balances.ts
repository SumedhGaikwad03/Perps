import { Decimal, clampZero, toDecimalOrZero } from "common";
import type { DbEventEntry, UserBalance } from "../types";

// Master register for user balances in RAM
const Balances: Map<string, UserBalance> = new Map();

// Track users whose RAM balance changed during a turn so Redis mirrors once per turn instead of 4-6x per fill
const dirtyBalanceUsers = new Set<string>();

let onDirtyBalance: (() => void) | null = null;

export function registerBalanceFlushHook(hook: () => void): void {
  onDirtyBalance = hook;
}

function markBalanceDirty(userId: string): void {
  dirtyBalanceUsers.add(userId);
  onDirtyBalance?.();
}

export function takeDirtyBalances(): Array<[string, UserBalance]> {
  if (dirtyBalanceUsers.size === 0) return [];

  const entries: Array<[string, UserBalance]> = [];
  for (const userId of dirtyBalanceUsers) {
    const bal = Balances.get(userId);
    if (bal) entries.push([userId, bal]);
  }
  dirtyBalanceUsers.clear();
  return entries;
}

export function getBalance(userId: string): UserBalance | undefined {
  return Balances.get(userId);
}

export function getOrCreateBalance(userId: string): UserBalance {
  let bal = Balances.get(userId);
  if (!bal) {
    bal = {
      available_bal: "0",
      locked_bal: "0",
    };
    Balances.set(userId, bal);
    markBalanceDirty(userId);
  }
  return bal;
}

export function setBalance(userId: string, balance: UserBalance): void {
  Balances.set(userId, {
    available_bal: balance.available_bal,
    locked_bal: balance.locked_bal,
  });
  markBalanceDirty(userId);
}

export function pushWalletEvent(
  userId: string,
  balance: UserBalance,
  dbEvents: DbEventEntry[],
): void {
  dbEvents.push({
    eventType: "WALLET_UPDATE",
    payload: {
      userId,
      amountAvail: balance.available_bal,
      amountLocked: balance.locked_bal,
    },
  });
}

export function adjustBalance(
  userId: string,
  deltas: { availDelta?: Decimal.Value; lockedDelta?: Decimal.Value },
  dbEvents?: DbEventEntry[],
): UserBalance {
  const current = getOrCreateBalance(userId);
  const nextAvail = clampZero(
    toDecimalOrZero(current.available_bal).plus(deltas.availDelta ?? 0),
  ).toString();
  const nextLocked = clampZero(
    toDecimalOrZero(current.locked_bal).plus(deltas.lockedDelta ?? 0),
  ).toString();

  const updated: UserBalance = {
    available_bal: nextAvail,
    locked_bal: nextLocked,
  };
  setBalance(userId, updated);

  if (dbEvents) {
    pushWalletEvent(userId, updated, dbEvents);
  }
  return updated;
}

// unlocks exact tracked remaining margin from a resting order so repeating decimals leave zero dust
export function unlockRestingOrderMargin(
  order: { lockedMargin: string; reduceOnly: boolean },
  userId: string,
  dbEvents: DbEventEntry[],
): Decimal {
  if (order.reduceOnly) {
    order.lockedMargin = "0";
    return new Decimal(0);
  }
  const userBalance = getBalance(userId);
  if (!userBalance) {
    order.lockedMargin = "0";
    return new Decimal(0);
  }

  const orderLockedMargin = toDecimalOrZero(order.lockedMargin);
  const userLockedBalance = toDecimalOrZero(userBalance.locked_bal);
  const marginToUnlock = Decimal.min(orderLockedMargin, userLockedBalance);
  order.lockedMargin = "0";

  if (marginToUnlock.gt(0)) {
    adjustBalance(
      userId,
      { availDelta: marginToUnlock, lockedDelta: marginToUnlock.neg() },
      dbEvents,
    );
  }
  return marginToUnlock;
}

// Postgres stores original initial lock on Order.lockedMargin, so hydration pro-rates remaining margin
export function prorateRestoredOrderMargin(
  origLockedMargin: Decimal.Value,
  totalQty: Decimal.Value,
  unexecutedQty: Decimal.Value,
  reduceOnly: boolean,
): string {
  if (reduceOnly) return "0";
  const totalQtyDecimal = toDecimalOrZero(totalQty);
  if (totalQtyDecimal.lte(0)) return "0";
  const originalLockedDecimal = toDecimalOrZero(origLockedMargin);
  const remainingQtyDecimal = clampZero(toDecimalOrZero(unexecutedQty));
  return originalLockedDecimal
    .times(remainingQtyDecimal)
    .dividedBy(totalQtyDecimal)
    .toString();
}

export function hasBalance(userId: string): boolean {
  return Balances.has(userId);
}

export function getAllBalances(): IterableIterator<[string, UserBalance]> {
  return Balances.entries();
}

// [DEMO - ISOLATED] Used only by src/demo/cleanup.ts to remove purged demo balances from RAM
export function deleteBalance(userId: string): boolean {
  dirtyBalanceUsers.delete(userId);
  return Balances.delete(userId);
}
// [/DEMO]

export function clearBalances(): void {
  Balances.clear();
  dirtyBalanceUsers.clear();
}
