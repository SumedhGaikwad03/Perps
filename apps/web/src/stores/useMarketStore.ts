import { safeDecimal } from "common/decimal";
import { create } from "zustand";
import { marketService } from "../services/api";
import type { Market, OrderbookData, TradeFill } from "../types";

interface MarketState {
  markets: Market[];
  activeMarket: Market | null;
  orderbook: OrderbookData;
  trades: TradeFill[];
  markPrice: string;
  insuranceFundBalance: string;
  wsConnected: boolean;
  setMarkets: (markets: Market[], initialMarketSymbolOrId?: string) => void;
  setActiveMarket: (market: Market) => void;
  setOrderbook: (data: Partial<OrderbookData>) => void;
  addTrades: (trades: TradeFill[]) => void;
  setMarkPrice: (price: string) => void;
  setWsConnected: (connected: boolean) => void;
  addMarket: (market: Market) => void;
  fetchMarkets: () => Promise<Market[]>;
  fetchDepth: (marketId: string) => Promise<void>;
  fetchRecentTrades: (marketId: string) => Promise<void>;
  fetchInsuranceFund: () => Promise<void>;
}

export const useMarketStore = create<MarketState>((set, get) => ({
  markets: [],
  activeMarket: null,
  orderbook: { bids: [], asks: [] },
  trades: [],
  markPrice: "0",
  insuranceFundBalance: "0",
  wsConnected: false,

  setMarkets: (markets, initialMarketSymbolOrId) => {
    let marketToLoad: Market | null = null;

    set((state) => {
      const requested = initialMarketSymbolOrId
        ? markets.find(
            (m) =>
              m.symbol.toUpperCase() === initialMarketSymbolOrId.toUpperCase() ||
              m.id === initialMarketSymbolOrId,
          )
        : null;
      const active = requested || state.activeMarket || markets[0] || null;
      const dInitialMark = safeDecimal(active?.markPrice);
      const initialMark =
        dInitialMark?.gt(0) && active?.markPrice
          ? active.markPrice
          : state.markPrice;

      if (active && state.activeMarket?.id !== active.id) {
        marketToLoad = active;
      }

      return { markets, activeMarket: active, markPrice: initialMark };
    });

    if (marketToLoad) {
      const targetId = (marketToLoad as Market).id;
      void get().fetchDepth(targetId);
      void get().fetchRecentTrades(targetId);
    }
  },

  addMarket: (market) => {
    let added = false;
    set((state) => {
      const existing = state.markets.find(
        (m) => m.id === market.id || m.symbol === market.symbol,
      );
      if (existing) return state;
      added = true;
      return {
        markets: [market, ...state.markets],
        activeMarket: market,
        orderbook: { bids: [], asks: [], timestamp: 0 },
        trades: [],
      };
    });
    if (added) {
      void get().fetchDepth(market.id);
      void get().fetchRecentTrades(market.id);
    }
  },

  fetchMarkets: async () => {
    try {
      const marketsData = await marketService.getMarkets();
      if (Array.isArray(marketsData) && marketsData.length > 0) {
        let initialTargetId: string | null = null;

        set((state) => {
          const currentActive = state.activeMarket;
          const stillExists = currentActive
            ? marketsData.find(
                (m: Market) =>
                  m.id === currentActive.id || m.symbol === currentActive.symbol,
              )
            : null;
          const target = stillExists || state.activeMarket || marketsData[0];
          if (target && !currentActive) {
            initialTargetId = target.id;
          }
          return {
            markets: marketsData,
            activeMarket: target,
          };
        });

        if (initialTargetId) {
          void get().fetchDepth(initialTargetId);
          void get().fetchRecentTrades(initialTargetId);
        }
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
          // ignore stale response if the user already switched to another market
          if (state.activeMarket && state.activeMarket.id !== marketId) {
            return state;
          }

          const incomingBids = depthData.bids || [];
          const incomingAsks = depthData.asks || [];
          const hasIncomingLevels =
            incomingBids.length > 0 || incomingAsks.length > 0;
          const hasCurrentLevels =
            state.orderbook.bids.length > 0 || state.orderbook.asks.length > 0;

          // never overwrite a populated live WS book with an empty REST fallback snapshot
          if (!hasIncomingLevels && hasCurrentLevels) {
            return state;
          }

          const incomingTs =
            typeof depthData.timestamp === "number" ? depthData.timestamp : 0;
          const currentTs = state.orderbook.timestamp ?? 0;

          // never roll backward over a newer live WS orderbook snapshot
          if (currentTs > 0 && incomingTs > 0 && incomingTs < currentTs) {
            return state;
          }

          const dDepthMark = safeDecimal(depthData.markPrice);
          return {
            orderbook: {
              bids: incomingBids,
              asks: incomingAsks,
              lastTradedPrice: depthData.lastTradedPrice,
              fundingRate: depthData.fundingRate,
              timestamp: incomingTs || state.orderbook.timestamp,
            },
            markPrice:
              dDepthMark?.gt(0) && depthData.markPrice !== undefined
                ? String(depthData.markPrice)
                : state.markPrice,
          };
        });
      }
    } catch (e) {
      console.error("Failed to fetch orderbook depth:", e);
    }
  },

  // load initial recent fills from postgres so the trade tape isn't empty on fresh load
  fetchRecentTrades: async (marketId: string) => {
    try {
      const rows = await marketService.getRecentTrades(marketId, 50);
      set((state) => {
        if (state.activeMarket && state.activeMarket.id !== marketId) {
          return state;
        }
        // keep any live WS trades at the top while deduping overlapping fills
        const seen = new Set<string>();
        const merged: TradeFill[] = [];
        for (const t of [...state.trades, ...rows]) {
          const key =
            t.makerOrderId && t.takerOrderId
              ? `${t.makerOrderId}:${t.takerOrderId}`
              : `${t.timestamp}:${t.price}:${t.qty}:${t.side}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(t);
          if (merged.length >= 50) break;
        }
        return { trades: merged };
      });
    } catch (e) {
      console.error("Failed to fetch recent trades:", e);
    }
  },

  setActiveMarket: (market) => {
    const currentId = get().activeMarket?.id;
    if (currentId === market.id) return;

    set((state) => {
      const dMark = safeDecimal(market.markPrice);
      return {
        activeMarket: market,
        orderbook: { bids: [], asks: [], timestamp: 0 },
        trades: [],
        markPrice:
          dMark?.gt(0) && market.markPrice ? market.markPrice : state.markPrice,
      };
    });
    void get().fetchDepth(market.id);
    void get().fetchRecentTrades(market.id);
  },

  // merges incoming orderbook snapshot with monotonic timestamps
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

  // batch multiple fills together so react doesn't re-render per fill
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

  // skip no-op re-renders if price didn't move
  setMarkPrice: (price) =>
    set((state) => (state.markPrice === price ? state : { markPrice: price })),

  setWsConnected: (connected) =>
    set((state) =>
      state.wsConnected === connected ? state : { wsConnected: connected },
    ),

  fetchInsuranceFund: async () => {
    try {
      const data = await marketService.getInsuranceFund();
      if (data?.balance !== undefined) {
        set((state) => {
          const next = String(data.balance);
          return state.insuranceFundBalance === next
            ? state
            : { insuranceFundBalance: next };
        });
      }
    } catch (e) {
      console.error("Failed to fetch insurance fund balance:", e);
    }
  },
}));
