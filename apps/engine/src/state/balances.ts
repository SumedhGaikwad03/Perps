import type { UserBalance } from "../types";

// Master register for balances to keep all the balances for the users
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

// Returns the user's balance if present in the state map, or undefined if the user has no balance record.
// Does NOT instantiate a default record.
export function getBalance(userId: string): UserBalance | undefined {
  return Balances.get(userId);
}

// Returns the user's balance if present; if absent, initializes and stores a zero balance
// record `{ available_bal: "0", locked_bal: "0" }` in the Map and returns it.
// Guarantees that callers receive a persistent reference in state, not a disconnected temporary object.
export function getOrCreateBalance(userId: string): UserBalance {
  let bal = Balances.get(userId);
  if (!bal) {
    bal = {
      available_bal: "0",
      locked_bal: "0",
    };
    Balances.set(userId, bal);
    // mark dirty so the new zero balance mirrors once with the rest of this turn
    markBalanceDirty(userId);
  }
  return bal;
}

// Sets or replaces a user's stored balance record in RAM and queues one batched Redis mirror
export function setBalance(userId: string, balance: UserBalance): void {
  Balances.set(userId, {
    available_bal: balance.available_bal,
    locked_bal: balance.locked_bal,
  });
  markBalanceDirty(userId);
}

// Updates a user's balance in RAM and queues one batched Redis mirror
export function updateBalance(
  userId: string,
  available_bal: string,
  locked_bal: string,
): void {
  Balances.set(userId, {
    available_bal,
    locked_bal,
  });
  markBalanceDirty(userId);
}

// Checks whether a user exists in the balance map.
export function hasBalance(userId: string): boolean {
  return Balances.has(userId);
}

// Removes a user's balance record from memory.
export function deleteBalance(userId: string): boolean {
  dirtyBalanceUsers.delete(userId);
  return Balances.delete(userId);
}

// expose all user balances map entries so engine snapshot can serialize them in one pass
export function getAllBalances(): IterableIterator<[string, UserBalance]> {
  return Balances.entries();
}
