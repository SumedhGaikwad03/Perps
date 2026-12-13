// this defines what each websocket connection holds in memory while it stays connected
export interface SocketData {
  id: string;
  userId?: string;
  subscriptions: Set<string>;
}

// incoming json commands the frontend or bot can send over the socket
export type ClientMessage =
  | { action: "ping" }
  | { action: "auth"; token: string }
  | { action: "subscribe"; channels: string[] }
  | { action: "unsubscribe"; channels: string[] };
