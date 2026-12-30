import type { WsClientMessage, WsServerMessage } from "common/ws";

type VoidListener = () => void;
type MessageListener = (msg: WsServerMessage) => void;

/**
 * Pure WebSocket transport for the gateway: handles connection, reconnects,
 * heartbeat pings, and typed message dispatch with zero store/domain coupling.
 */
export class WsClient {
  private ws: WebSocket | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private isConnecting = false;
  private intentionalClose = false;

  private openListeners = new Set<VoidListener>();
  private messageListeners = new Set<MessageListener>();
  private closeListeners = new Set<VoidListener>();

  constructor(
    private readonly url: string,
    private readonly heartbeatMs = 15000,
    private readonly reconnectDelayMs = 3000,
  ) {}

  public isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  public onOpen(listener: VoidListener): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  public onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  public onClose(listener: VoidListener): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  public connect(): void {
    if (this.isConnecting || this.isConnected()) return;

    this.intentionalClose = false;
    this.isConnecting = true;
    this.clearReconnectTimer();

    try {

      const socket = new WebSocket(this.url);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        this.isConnecting = false;
        console.log("[WS] Connected to Gateway at", this.url);
        this.startHeartbeat();
        for (const listener of this.openListeners) {
          listener();
        }
      };

      
      socket.onmessage = (event) => {
        if (this.ws !== socket) return;
        try {
          const payload = JSON.parse(event.data) as WsServerMessage;
          for (const listener of this.messageListeners) {
            listener(payload);
          }
        } catch (e) {
          console.error("[WS] Error parsing message:", e);
        }
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.isConnecting = false;
        this.clearHeartbeat();

        for (const listener of this.closeListeners) {
          listener();
        }

        if (!this.intentionalClose) {
          console.warn("[WS] Connection lost. Reconnecting in 3s...");
          this.reconnectTimeout = setTimeout(
            () => this.connect(),
            this.reconnectDelayMs,
          );
        }
      };

      socket.onerror = (err) => {
        console.error("[WS] Socket error:", err);
        socket.close();
      };
    } catch {
      this.isConnecting = false;
      if (!this.intentionalClose) {
        this.reconnectTimeout = setTimeout(
          () => this.connect(),
          this.reconnectDelayMs,
        );
      }
    }
  }

  public send(data: WsClientMessage): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
      return true;
    }
    return false;
  }

  public disconnect(): void {
    this.intentionalClose = true;
    this.isConnecting = false;
    this.clearHeartbeat();
    this.clearReconnectTimer();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.close();
    }
  }

  public reconnect(): void {
    this.disconnect();
    this.connect();
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.pingInterval = setInterval(() => {
      this.send({ action: "ping" });
    }, this.heartbeatMs);
  }

  private clearHeartbeat(): void {
    if (this.pingInterval !== null) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimeout !== null) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }
}
