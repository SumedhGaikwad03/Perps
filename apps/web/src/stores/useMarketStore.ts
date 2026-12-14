import { create } from "zustand";
import type { Market, OrderbookData, TradeFill } from "../types";
import { marketService } from "../services/api";

interface MarketState {
  markets: Market[];
  activeMarket: Market | null;
  orderbook: OrderbookData;
  trades: TradeFill[];
  markPrice: string;
  insuranceFundBalance: string;
  setMarkets: (markets: Market[]) => void;
  setActiveMarket: (market: Market) => void;
  setOrderbook: (data: Partial<OrderbookData>) => void;
  addTrade: (trade: TradeFill) => void;
  addTrades: (trades: TradeFill[]) => void;
  setTrades: (trades: TradeFill[]) => void;
  setMarkPrice: (price: string) => void;
  addMarket: (market: Market) => void;
  fetchMarkets: () => Promise<Market[]>;
  fetchDepth: (marketId: string) => Promise<void>;
  fetchInsuranceFund: () => Promise<void>;
}

export const useMarketStore = create<MarketState>((set, get) => ({
  markets: [],
  activeMarket: null,
  orderbook: { bids: [], asks: [] },
  trades: [],
  markPrice: "0",
  insuranceFundBalance: "0",

  setMarkets: (markets) => {
    set((state) => {
      const active = state.activeMarket || markets[0] || null;
      const initialMark = active?.markPrice && parseFloat(active.markPrice) > 0 ? active.markPrice : state.markPrice;
      if (active) {
        setTimeout(() => get().fetchDepth(active.id), 0);
      }
      return { markets, activeMarket: active, markPrice: initialMark };
    });
  },

  addMarket: (market) => {
    set((state) => {
      const existing = state.markets.find((m) => m.id === market.id || m.symbol === market.symbol);
      if (existing) return state;
      return {
        markets: [market, ...state.markets],
        activeMarket: market,
      };
    });
    get().fetchDepth(market.id);
  },

  fetchMarkets: async () => {
    try {
      const marketsData = await marketService.getMarkets();
      if (Array.isArray(marketsData) && marketsData.length > 0) {
        set((state) => {
          const currentActive = state.activeMarket;
          const stillExists = currentActive
            ? marketsData.find((m: Market) => m.id === currentActive.id || m.symbol === currentActive.symbol)
            : null;
          const target = stillExists || state.activeMarket || marketsData[0];
          if (target) {
            setTimeout(() => get().fetchDepth(target.id), 0);
          }
          return {
            markets: marketsData,
            activeMarket: target,
          };
        });
        return marketsData;
      }
      return get().markets;
    } catch (err) {
      console.error("Failed to fetch markets:", err);
      return get().markets;
    }
  },

  fetchDepth: async (marketId: string) => {
    try {
      const res = await marketService.getDepth(marketId);
      const depthData = res?.data || res;
      if (depthData) {
        set((state) => {
          // Ignore stale response if the user already switched to another market
          if (state.activeMarket && state.activeMarket.id !== marketId) {
            return state;
          }

          const incomingBids = depthData.bids || [];
          const incomingAsks = depthData.asks || [];
          const hasIncomingLevels = incomingBids.length > 0 || incomingAsks.length > 0;
          const hasCurrentLevels =
            state.orderbook.bids.length > 0 || state.orderbook.asks.length > 0;

          // Never overwrite a populated live WS book with an empty REST fallback snapshot
          if (!hasIncomingLevels && hasCurrentLevels) {
            return state;
          }

          const incomingTs =
            typeof depthData.timestamp === "number" ? depthData.timestamp : 0;
          const currentTs = state.orderbook.timestamp ?? 0;

          // Never roll backward over a newer live WS orderbook snapshot
          if (currentTs > 0 && incomingTs > 0 && incomingTs < currentTs) {
            return state;
          }

          return {
            orderbook: {
              bids: incomingBids,
              asks: incomingAsks,
              lastTradedPrice: depthData.lastTradedPrice,
              fundingRate: depthData.fundingRate,
              timestamp: incomingTs || state.orderbook.timestamp,
            },
            markPrice:
              depthData.markPrice && parseFloat(depthData.markPrice) > 0
                ? String(depthData.markPrice)
                : state.markPrice,
          };
        });
      }
    } catch (e) {
      console.error("Failed to fetch orderbook depth:", e);
    }
  },

  setActiveMarket: (market) => {
    set((state) => ({
      activeMarket: market,
      orderbook: { bids: [], asks: [], timestamp: 0 },
      trades: [],
      markPrice: market.markPrice && parseFloat(market.markPrice) > 0 ? market.markPrice : state.markPrice,
    }));
    get().fetchDepth(market.id);
  },

  // merges the incoming orderbook snapshot data with the current store (enforcing monotonic timestamps)
  setOrderbook: (data) => {
    set((state) => {
      const incomingTs = typeof data.timestamp === "number" ? data.timestamp : 0;
      const currentTs = state.orderbook.timestamp ?? 0;
      if (currentTs > 0 && incomingTs > 0 && incomingTs < currentTs) {
        return state;
      }
      return {
        orderbook: {
          ...state.orderbook,
          ...data,
        },
      };
    });
  },

  // pushes single trade and keeps last 50 trades in the array here 
  addTrade: (trade) => {
    set((state) => ({
      trades: [trade, ...state.trades.slice(0, 49)],
      orderbook: {
        ...state.orderbook,
        lastTradedPrice: trade.price,
      },
    }));
  },

  // atomic batch update for multiple fills so react does not re-render 50 times in a row bro 
  addTrades: (newTrades) => {
    if (!newTrades || newTrades.length === 0) return;
    set((state) => {
      const latestPrice = newTrades[0]?.price || state.orderbook.lastTradedPrice;
      return {
        trades: [...newTrades, ...state.trades].slice(0, 50),
        orderbook: {
          ...state.orderbook,
          lastTradedPrice: latestPrice,
        },
      };
    });
  },

  setTrades: (trades) => set({ trades }),

  // guard to prevent no-op re-renders if price is identical 
  setMarkPrice: (price) =>
    set((state) => (state.markPrice === price ? state : { markPrice: price })),

  // pull the latest reserve fund balance from backend so header + markets page stay fresh
  fetchInsuranceFund: async () => {
    try {
      const data = await marketService.getInsuranceFund();
      if (data?.balance !== undefined) {
        set((state) => {
          const next = String(data.balance);
          return state.insuranceFundBalance === next ? state : { insuranceFundBalance: next };
        });
      }
    } catch (e) {
      console.error("Failed to fetch insurance fund balance:", e);
    }
  },
}));
