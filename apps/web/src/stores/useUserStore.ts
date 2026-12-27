import { safeDecimal, toDecimalOrZero } from "common/decimal";
import { create } from "zustand";
import { userService } from "../services/api";
import type {
  OpenOrder,
  Position,
  UserTradeHistoryItem,
  UserWallet,
} from "../types";
import { useAuthStore } from "./useAuthStore";

interface UserState {
  positions: Position[];
  openOrders: OpenOrder[];
  tradeHistory: UserTradeHistoryItem[];
  isLoading: boolean;
  isTradeHistoryLoading: boolean;
  setPositions: (positions: Position[]) => void;
  setOpenOrders: (orders: OpenOrder[]) => void;
  resetUserState: () => void;
  hydrateSnapshot: (data: unknown) => UserWallet | null;
  fetchLiveUser: () => Promise<UserWallet | null>;
  fetchTradeHistory: () => Promise<void>;
  updateOrder: (order: Partial<OpenOrder> & { orderId: string }) => void;
}

interface RawLiveSnapshot {
  postions?: unknown;
  positions?: unknown;
  openOrders?: unknown;
  balances?: {
    available_bal?: string;
    amountAvail?: string;
    locked_bal?: string;
    amountLocked?: string;
  } | null;
}

// shared parser so ws USER_SNAPSHOT and http /user/live hydrate the exact same way bro
function parseLiveSnapshot(rawData: unknown): {
  positions: Position[];
  openOrders: OpenOrder[];
  wallet: UserWallet | null;
} {
  const data =
    typeof rawData === "object" && rawData !== null
      ? (rawData as RawLiveSnapshot)
      : {};
  const positionsList: Position[] = [];
  const rawPositions = data.postions || data.positions || [];
  const posArr = Array.isArray(rawPositions)
    ? rawPositions
    : Object.values(rawPositions);

  for (const posData of posArr) {
    try {
      const parsed = typeof posData === "string" ? JSON.parse(posData) : posData;
      const dQty = parsed ? safeDecimal(parsed.qty) : null;
      if (parsed && dQty?.gt(0)) {
        positionsList.push({
          marketId: parsed.marketId,
          symbol: parsed.symbol,
          baseToken: parsed.baseToken,
          side: parsed.side || (dQty.gt(0) ? "LONG" : "SHORT"),
          qty: String(parsed.qty),
          entryPrice: String(parsed.entryPrice ?? "0"),
          margin: String(parsed.margin ?? "0"),
          leverage: String(parsed.leverage ?? "1"),
          liquidationPrice: parsed.liquidationPrice
            ? String(parsed.liquidationPrice)
            : null,
        });
      }
    } catch (err) {
      console.warn("[UserStore] Failed to parse position entry:", err);
    }
  }

  const ordersList: OpenOrder[] = [];
  const rawOrders = data.openOrders || [];
  const ordersArr = Array.isArray(rawOrders)
    ? rawOrders
    : Object.values(rawOrders);

  for (const orderData of ordersArr) {
    try {
      const parsed =
        typeof orderData === "string" ? JSON.parse(orderData) : orderData;
      if (!parsed) continue;

      const status = parsed.status || "OPEN";
      const dFilled = toDecimalOrZero(parsed.filledQty ?? parsed.executeQty);
      const dQty = safeDecimal(parsed.qty);

      if (status === "FILLED" || status === "CANCELLED") continue;
      if (dQty?.gt(0) && dFilled.gte(dQty)) continue;

      ordersList.push({
        orderId: parsed.orderId || parsed.id,
        marketId: parsed.marketId,
        symbol: parsed.symbol,
        side: parsed.side || parsed.orderSide || "BID",
        price:
          parsed.price !== undefined &&
          parsed.price !== null &&
          parsed.price !== ""
            ? String(parsed.price)
            : "0",
        qty: String(parsed.qty ?? "0"),
        filledQty: dFilled.toString(),
        status: dFilled.gt(0) ? "PARTIALLY_FILLED" : "OPEN",
        orderType: parsed.orderType || "LIMIT",
        timeInForce: parsed.timeInForce || "GTC",
        reduceOnly: Boolean(parsed.reduceOnly),
        lockedMargin:
          parsed.lockedMargin !== undefined
            ? String(parsed.lockedMargin)
            : undefined,
        leverage:
          parsed.leverage !== undefined ? String(parsed.leverage) : undefined,
        createdAt: parsed.createdAt,
      });
    } catch (err) {
      console.warn("[UserStore] Failed to parse open order entry:", err);
    }
  }

  const balances = data.balances;
  const wallet: UserWallet | null = balances
    ? {
        amountAvail: String(
          balances.available_bal ?? balances.amountAvail ?? "0",
        ),
        amountLocked: String(
          balances.locked_bal ?? balances.amountLocked ?? "0",
        ),
      }
    : null;

  return { positions: positionsList, openOrders: ordersList, wallet };
}

export const useUserStore = create<UserState>((set) => ({
  positions: [],
  openOrders: [],
  tradeHistory: [],
  isLoading: false,
  isTradeHistoryLoading: false,

  setPositions: (positions) => set({ positions }),
  setOpenOrders: (openOrders) => set({ openOrders }),
  resetUserState: () =>
    set({
      positions: [],
      openOrders: [],
      tradeHistory: [],
      isLoading: false,
      isTradeHistoryLoading: false,
    }),

  updateOrder: (updated) => {
    set((state) => {
      if (updated.status === "FILLED" || updated.status === "CANCELLED") {
        return {
          openOrders: state.openOrders.filter(
            (o) => o.orderId !== updated.orderId,
          ),
        };
      }
      return {
        openOrders: state.openOrders.map((o) =>
          o.orderId === updated.orderId ? { ...o, ...updated } : o,
        ),
      };
    });
  },

  hydrateSnapshot: (data) => {
    const { positions, openOrders, wallet } = parseLiveSnapshot(data);
    set({ positions, openOrders, isLoading: false });
    if (wallet) {
      useAuthStore.getState().setWallet(wallet);
    }
    return wallet;
  },

  // single /user/live sync updating positions, openOrders, and auth wallet together
  fetchLiveUser: async () => {
    try {
      set({ isLoading: true });
      const live = await userService.getLiveState();

      if (live) {
        const data = live?.data || live;
        const { positions, openOrders, wallet } = parseLiveSnapshot(data);
        set({ positions, openOrders });
        if (wallet) {
          useAuthStore.getState().setWallet(wallet);
        }
        return wallet;
      }
      return null;
    } catch (err) {
      console.error("Failed to fetch live user state:", err);
      return null;
    } finally {
      set({ isLoading: false });
    }
  },

  fetchTradeHistory: async () => {
    try {
      set({ isTradeHistoryLoading: true });
      const res = await userService.getTradeHistory();
      const rows = Array.isArray(res?.data)
        ? res.data
        : Array.isArray(res)
          ? res
          : [];
      set({ tradeHistory: rows });
    } catch (err) {
      console.error("Failed to fetch trade history:", err);
    } finally {
      set({ isTradeHistoryLoading: false });
    }
  },
}));

// clear cached user positions, orders, and fills automatically whenever account changes or logs out
let lastTrackedUserId = useAuthStore.getState().user?.id;
useAuthStore.subscribe((state) => {
  const nextUserId = state.user?.id;
  if (nextUserId !== lastTrackedUserId) {
    lastTrackedUserId = nextUserId;
    useUserStore.getState().resetUserState();
  }
});
