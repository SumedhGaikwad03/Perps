import {
  isControlMessage,
  isDepthMessage,
  isMarkPriceMessage,
  isTradesMessage,
  isUserMessage,
  wsChannels,
  type TradeTapeFill,
  type WsServerMessage,
} from "common";
import { useMarketStore } from "../stores/useMarketStore";
import { useUserStore } from "../stores/useUserStore";
import { useAuthStore } from "../stores/useAuthStore";
import type { OrderbookData, TradeFill } from "../types";
import { WsClient } from "./wsClient";

const WS_URL = import.meta.env.VITE_WS_URL || "ws://localhost:3001";

/**
 * Bridges WebSocket gateway events to Zustand stores with requestAnimationFrame
 * batching and one-way auth subscription (no direct Binance feed or circular store imports).
 */
class WsStoreSync {
  private readonly client: WsClient;
  private currentSymbol: string | null = null;
  private hasOpenedOnce = false;

  private pendingMarkPrice: string | null = null;
  private pendingOrderbook: OrderbookData | null = null;
  private pendingTrades: TradeFill[] = [];
  private rafId: number | null = null;

  constructor(client: WsClient) {
    this.client = client;

    this.client.onOpen(() => {
      const isReconnect = this.hasOpenedOnce;
      this.hasOpenedOnce = true;

      const token = useAuthStore.getState().user?.token;
      if (token) {
        this.client.send({ action: "auth", token });
      }
      if (this.currentSymbol) {
        this.subscribeToMarket(this.currentSymbol);
      }

      // Reconcile missed snapshots via REST whenever the socket recovers after a disconnect.
      if (isReconnect) {
        const activeMarket = useMarketStore.getState().activeMarket;
        if (activeMarket) {
          void useMarketStore.getState().fetchDepth(activeMarket.id);
        }
        if (token) {
          void this.syncUserFromRest();
        }
      }
    });

    this.client.onMessage((payload) => {
      this.handleMessage(payload);
    });

    this.client.onClose(() => {
      this.clearPendingBuffers();
    });

    // React one-way to auth changes so stores never import WS transport directly.
    useAuthStore.subscribe((state, prevState) => {
      const nextToken = state.user?.token;
      const prevToken = prevState.user?.token;
      if (nextToken === prevToken) return;

      if (nextToken) {
        if (this.client.isConnected()) {
          this.client.send({ action: "auth", token: nextToken });
        } else {
          this.client.connect();
        }
        void this.syncUserFromRest();
      } else {
        // Logout: drop server-side userSockets binding cleanly by reconnecting anonymously.
        this.clearPendingBuffers();
        this.hasOpenedOnce = false;
        if (this.client.isConnected()) {
          this.client.reconnect();
        }
      }
    });
  }

  private async syncUserFromRest(): Promise<void> {
    if (!useAuthStore.getState().isAuthenticated) return;
    const latestWallet = await useUserStore.getState().fetchLiveUser();
    if (latestWallet) {
      useAuthStore.getState().setWallet(latestWallet);
    }
  }

  public connect(symbol?: string): void {
    if (symbol) {
      if (this.client.isConnected() && symbol !== this.currentSymbol) {
        this.switchSymbol(symbol);
      } else {
        this.currentSymbol = symbol;
      }
    }
    this.client.connect();
  }

  public switchSymbol(newSymbol: string): void {
    if (!this.client.isConnected()) {
      this.currentSymbol = newSymbol;
      this.clearPendingBuffers();
      return;
    }

    if (this.currentSymbol && this.currentSymbol !== newSymbol) {
      const oldMarket = useMarketStore
        .getState()
        .markets.find((m) => m.symbol === this.currentSymbol);
      const oldBase = oldMarket?.baseToken || "BTC";

      this.client.send({
        action: "unsubscribe",
        channels: [
          wsChannels.depth(this.currentSymbol),
          wsChannels.trades(this.currentSymbol),
          wsChannels.markPrice(this.currentSymbol),
          wsChannels.markPrice(oldBase),
        ],
      });
    }

    // Discard buffered ticks from the previous market before subscribing to the new one.
    this.clearPendingBuffers();
    this.currentSymbol = newSymbol;
    this.subscribeToMarket(newSymbol);
  }

  public isConnected(): boolean {
    return this.client.isConnected();
  }

  public disconnect(): void {
    this.clearPendingBuffers();
    this.client.disconnect();
  }

  private subscribeToMarket(symbol: string): void {
    const marketObj = useMarketStore
      .getState()
      .markets.find((m) => m.symbol === symbol);
    const baseToken = marketObj?.baseToken || "BTC";

    this.client.send({
      action: "subscribe",
      channels: [
        wsChannels.depth(symbol),
        wsChannels.trades(symbol),
        wsChannels.markPrice(symbol),
        wsChannels.markPrice(baseToken),
      ],
    });
  }

  private scheduleFlush(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;

      if (this.pendingMarkPrice !== null) {
        useMarketStore.getState().setMarkPrice(this.pendingMarkPrice);
        this.pendingMarkPrice = null;
      }

      if (this.pendingOrderbook !== null) {
        useMarketStore.getState().setOrderbook(this.pendingOrderbook);
        this.pendingOrderbook = null;
      }

      if (this.pendingTrades.length > 0) {
        useMarketStore.getState().addTrades(this.pendingTrades);
        this.pendingTrades = [];
      }
    });
  }

  private clearPendingBuffers(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pendingMarkPrice = null;
    this.pendingOrderbook = null;
    this.pendingTrades = [];
  }

  private handleMessage(payload: WsServerMessage): void {
    if (isControlMessage(payload)) {
      return;
    }

    if (isMarkPriceMessage(payload)) {
      const { data } = payload;
      if (data.markPrice && parseFloat(data.markPrice) > 0) {
        this.pendingMarkPrice = String(data.markPrice);
        this.scheduleFlush();
      }
      return;
    }

    if (isDepthMessage(payload)) {
      const { data } = payload;
      this.pendingOrderbook = {
        bids: data.bids || [],
        asks: data.asks || [],
        lastTradedPrice: data.lastTradedPrice,
        fundingRate: data.fundingRate,
        timestamp: data.timestamp,
      };
      if (data.markPrice && parseFloat(data.markPrice) > 0) {
        this.pendingMarkPrice = String(data.markPrice);
      }
      this.scheduleFlush();
      return;
    }

    if (isTradesMessage(payload)) {
      const { data } = payload;
      if (Array.isArray(data.fills)) {
        const newTrades: TradeFill[] = data.fills.map((fill: TradeTapeFill) => ({
          price: fill.price,
          qty: fill.qty,
          timestamp: data.timestamp || Date.now(),
          side: fill.takerSide === "BID" ? "BUY" : "SELL",
          makerOrderId: fill.makerOrderId,
          takerOrderId: fill.takerOrderId,
        }));
        this.pendingTrades.unshift(...newTrades);
        this.scheduleFlush();
      }
      return;
    }

    if (isUserMessage(payload)) {
      const { data } = payload;
      switch (data.eventType) {
        case "USER_SNAPSHOT": {
          const wallet = useUserStore.getState().hydrateSnapshot(data);
          if (wallet) {
            useAuthStore.getState().setWallet(wallet);
          }
          return;
        }
        case "WALLET_UPDATE": {
          useAuthStore.getState().setWallet({
            amountAvail: String(data.amountAvail ?? data.available_bal ?? "0"),
            amountLocked: String(data.amountLocked ?? data.locked_bal ?? "0"),
          });
          return;
        }
        case "ORDER_UPDATE": {
          useUserStore.getState().updateOrder({
            orderId: data.orderId,
            status: data.status,
            filledQty: data.executeQty,
          });
          return;
        }
        case "ORDER_CANCELLED": {
          useUserStore.getState().updateOrder({
            orderId: data.orderId,
            status: data.status,
          });
          return;
        }
      }
    }
  }
}

export const wsClient = new WsClient(WS_URL);
export const wsStoreSync = new WsStoreSync(wsClient);
