import { safeDecimal } from "common/decimal";
import {
  isControlMessage,
  isDepthMessage,
  isMarkPriceMessage,
  isTradesMessage,
  isUserMessage,
  type TradeTapeFill,
  type WsServerMessage,
  wsChannels,
} from "common/ws";
import { useAuthStore } from "../stores/useAuthStore";
import { useMarketStore } from "../stores/useMarketStore";
import { useUserStore } from "../stores/useUserStore";
import type { OrderbookData, TradeFill } from "../types";
import { WsClient } from "./wsClient";

export function resolveWsUrl(
  configured: string | undefined = import.meta.env.VITE_WS_URL,
  isProd = Boolean(import.meta.env.PROD),
  locationLike: { protocol: string; host: string } | undefined =
    typeof window !== "undefined" ? window.location : undefined,
): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  if (isProd && locationLike?.host) {
    const protocol = locationLike.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${locationLike.host}/ws`;
  }
  return "ws://localhost:3001";
}

const WS_URL = resolveWsUrl();

// bridges WebSocket gateway events to Zustand stores with requestAnimationFrame batching
export class WsStoreSync {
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
      useMarketStore.getState().setWsConnected(true);

      const token = useAuthStore.getState().user?.token;
      
      if (token) {
        this.client.send({ action: "auth", token });
        // hydrate on initial open as well so persisted reloads recover wallet/positions immediately
        void useUserStore.getState().fetchLiveUser();
      }

      if (this.currentSymbol) {
        this.subscribeToMarket(this.currentSymbol);
      }

      // reconcile missed market snapshots via REST whenever the socket recovers after a disconnect
      if (isReconnect) {
        const activeMarket = useMarketStore.getState().activeMarket;
        if (activeMarket) {
          void useMarketStore.getState().fetchDepth(activeMarket.id);
          void useMarketStore.getState().fetchRecentTrades(activeMarket.id);
        }
      }
    });

    this.client.onMessage((payload) => {
      this.handleMessage(payload);
    });

    this.client.onClose(() => {
      useMarketStore.getState().setWsConnected(false);
      this.clearPendingBuffers();
    });

    // react one-way to auth changes so stores never import WS transport directly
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
        void useUserStore.getState().fetchLiveUser();
      } else {
        // logout: drop server-side userSockets binding cleanly by reconnecting anonymously
        this.clearPendingBuffers();
        this.hasOpenedOnce = false;
        if (this.client.isConnected()) {
          this.client.reconnect();
        }
      }
    });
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
    if (this.currentSymbol === newSymbol && this.client.isConnected()) {
      return;
    }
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

    // discard buffered ticks from the previous market before subscribing to the new one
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

  public handleMessage(payload: WsServerMessage): void {
    if (isControlMessage(payload)) {
      return;
    }

    if (isMarkPriceMessage(payload)) {
      const { data } = payload;
      const dMark = safeDecimal(data.markPrice);
      if (dMark?.gt(0)) {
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
      const dMark = safeDecimal(data.markPrice);
      if (dMark?.gt(0)) {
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
          useUserStore.getState().hydrateSnapshot(data);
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
