import {
  isControlMessage,
  isDepthMessage,
  isMarkPriceMessage,
  isTradesMessage,
  isUserMessage,
  wsChannels,
  type TradeTapeFill,
  type WsClientMessage,
  type WsServerMessage,
} from "common";
import { useMarketStore } from "../stores/useMarketStore";
import { useUserStore } from "../stores/useUserStore";
import { useAuthStore } from "../stores/useAuthStore";
import type { OrderbookData, TradeFill } from "../types";

const WS_URL = "ws://localhost:3001";

class WebSocketManager {
  private ws: WebSocket | null = null;
  private binanceWs: WebSocket | null = null;
  private currentSymbol: string | null = null;
  private pingInterval: any = null;
  private reconnectTimeout: any = null;
  private isConnecting = false;

  // we buffer incoming websocket ticks here so the ui updates smoothly on each frame 
  // this eliminates jitter and makes sure react does not choke when trades happen fast 
  private pendingMarkPrice: string | null = null;
  private pendingOrderbook: OrderbookData | null = null;
  private pendingTrades: TradeFill[] = [];
  private rafId: number | null = null;

  // request animation frame flushes all the buffered data in one clean go 
  private scheduleFlush() {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;

      // update mark price if we got a new tick 
      if (this.pendingMarkPrice !== null) {
        useMarketStore.getState().setMarkPrice(this.pendingMarkPrice);
        this.pendingMarkPrice = null;
      }

      // update orderbook depth snapshot 
      if (this.pendingOrderbook !== null) {
        useMarketStore.getState().setOrderbook(this.pendingOrderbook);
        this.pendingOrderbook = null;
      }

      // append all the new trades to the tape in one atomic update 
      if (this.pendingTrades.length > 0) {
        useMarketStore.getState().addTrades(this.pendingTrades);
        this.pendingTrades = [];
      }
    });
  }

  public initBinanceFeed() {
    try {
      if (this.binanceWs) return;
      this.binanceWs = new WebSocket(
        "wss://stream.binance.com:9443/stream?streams=btcusdt@ticker/ethusdt@ticker/solusdt@ticker"
      );

      this.binanceWs.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          const tick = msg.data;
          if (!tick?.s || !tick?.c) return;

          const symbolUpper = tick.s.toUpperCase();
          const baseToken = symbolUpper.startsWith("BTC")
            ? "BTC"
            : symbolUpper.startsWith("ETH")
            ? "ETH"
            : symbolUpper.startsWith("SOL")
            ? "SOL"
            : null;

          const currentMarket = useMarketStore.getState().activeMarket;
          const activeBase = (currentMarket?.baseToken || "BTC").toUpperCase();

          if (baseToken === activeBase && parseFloat(tick.c) > 0) {
            this.pendingMarkPrice = String(tick.c);
            this.scheduleFlush();
          }
        } catch {}
      };

      this.binanceWs.onerror = () => {};
      this.binanceWs.onclose = () => {
        this.binanceWs = null;
        setTimeout(() => this.initBinanceFeed(), 5000);
      };
    } catch {}
  }

  public connect(symbol?: string) {
    this.initBinanceFeed();
    const token = localStorage.getItem("perps_token");

    if (this.isConnecting || (this.ws && this.ws.readyState === WebSocket.OPEN)) {
      if (token) {
        this.authenticate(token);
      }
      if (symbol && symbol !== this.currentSymbol) {
        this.switchSymbol(symbol);
      }
      return;
    }

    this.isConnecting = true;
    if (symbol) this.currentSymbol = symbol;

    const url = token ? `${WS_URL}?token=${token}` : WS_URL;

    try {
      this.ws = new WebSocket(url);

      this.ws.onopen = () => {
        this.isConnecting = false;
        console.log("[WS] Connected to Gateway at", WS_URL);

        // start keepalive heartbeat ping
        this.startHeartbeat();

        // authenticate in-socket if token exists
        if (token) {
          this.send({ action: "auth", token });
        }

        // subscribe to current market streams if symbol is selected
        if (this.currentSymbol) {
          this.subscribeToMarket(this.currentSymbol);
        }
      };

      this.ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data) as WsServerMessage;
          this.handleMessage(payload);
        } catch (e) {
          console.error("[WS] Error parsing message:", e);
        }
      };

      this.ws.onclose = () => {
        this.isConnecting = false;
        this.cleanup();
        console.warn("[WS] Connection lost. Reconnecting in 3s...");
        this.reconnectTimeout = setTimeout(() => this.connect(this.currentSymbol || undefined), 3000);
      };

      this.ws.onerror = (err) => {
        console.error("[WS] Socket error:", err);
        this.ws?.close();
      };
    } catch (e) {
      this.isConnecting = false;
      this.reconnectTimeout = setTimeout(() => this.connect(this.currentSymbol || undefined), 3000);
    }
  }

  public switchSymbol(newSymbol: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.currentSymbol = newSymbol;
      return;
    }

    if (this.currentSymbol) {
      const oldMarket = useMarketStore.getState().markets.find((m) => m.symbol === this.currentSymbol);
      const oldBase = oldMarket?.baseToken || "BTC";
      // unsubscribe from old channels
      this.send({
        action: "unsubscribe",
        channels: [
          wsChannels.depth(this.currentSymbol),
          wsChannels.trades(this.currentSymbol),
          wsChannels.markPrice(this.currentSymbol),
          wsChannels.markPrice(oldBase),
        ],
      });
    }

    this.currentSymbol = newSymbol;
    this.subscribeToMarket(newSymbol);
  }

  public isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  public authenticate(token: string) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.send({ action: "auth", token });
    }
  }

  private subscribeToMarket(symbol: string) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    const marketObj = useMarketStore.getState().markets.find((m) => m.symbol === symbol);
    const baseToken = marketObj?.baseToken || "BTC";

    this.send({
      action: "subscribe",
      channels: [
        wsChannels.depth(symbol),
        wsChannels.trades(symbol),
        wsChannels.markPrice(symbol),
        wsChannels.markPrice(baseToken),
      ],
    });
  }

  private handleMessage(payload: WsServerMessage) {
    if (isControlMessage(payload)) {
      if (payload.type === "pong") return;
      return;
    }

    // real-time mark price from websocket gateway
    if (isMarkPriceMessage(payload)) {
      const { data } = payload;
      if (data.markPrice && parseFloat(data.markPrice) > 0) {
        this.pendingMarkPrice = String(data.markPrice);
        this.scheduleFlush();
      }
      return;
    }

    // real-time depth book updates coming from matching engine
    if (isDepthMessage(payload)) {
      const { data } = payload;
      this.pendingOrderbook = {
        bids: data.bids || [],
        asks: data.asks || [],
        lastTradedPrice: data.lastTradedPrice,
        fundingRate: data.fundingRate,
      };
      // only update markPrice if explicit markPrice is provided here
      if (data.markPrice && parseFloat(data.markPrice) > 0) {
        this.pendingMarkPrice = String(data.markPrice);
      }
      this.scheduleFlush();
      return;
    }

    // real-time trade tape fills coming from matching engine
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

    // private user events routed from pub:user:<userId> or initial connect snapshot
    if (isUserMessage(payload)) {
      const { data } = payload;
      switch (data.eventType) {
        // full user state snapshot pushed straight from engine RAM or ws initial auth (zero http polling bro)
        case "USER_SNAPSHOT": {
          const wallet = useUserStore.getState().hydrateSnapshot(data);
          if (wallet) {
            useAuthStore.getState().setWallet(wallet);
          }
          return;
        }
        // real-time wallet update (WALLET_UPDATE)
        case "WALLET_UPDATE": {
          useAuthStore.getState().setWallet({
            amountAvail: String(data.amountAvail ?? data.available_bal ?? "0"),
            amountLocked: String(data.amountLocked ?? data.locked_bal ?? "0"),
          });
          return;
        }
        // private user order updates (ORDER_UPDATE, ORDER_CANCELLED)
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

  private send(data: WsClientMessage) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  private startHeartbeat() {
    clearInterval(this.pingInterval);
    this.pingInterval = setInterval(() => {
      this.send({ action: "ping" });
    }, 15000);
  }

  private cleanup() {
    clearInterval(this.pingInterval);
    clearTimeout(this.reconnectTimeout);
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public disconnect() {
    this.cleanup();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    if (this.binanceWs) {
      this.binanceWs.close();
      this.binanceWs = null;
    }
  }
}

export const wsManager = new WebSocketManager();
