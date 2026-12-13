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

// outgoing envelope: for public feeds `channel` is the topic (e.g. "depth:BTC_USD_PERP");
// for private user events `channel` is `userId` (required by bots and frontend listeners)
export interface ServerChannelMessage<T = unknown> {
  channel: string;
  data: T;
}
