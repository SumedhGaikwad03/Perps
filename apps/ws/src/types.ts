import type {
  WsClientMessage,
  WsServerMessage,
} from "common";

// this defines what each websocket connection holds in memory while it stays connected
export interface SocketData {
  id: string;
  userId?: string;
  subscriptions: Set<string>;
}

// incoming json commands and outgoing envelopes are owned by packages/common/ws-protocol.ts
export type ClientMessage = WsClientMessage;
export type { WsClientMessage, WsServerMessage };

export interface ServerChannelMessage<T = unknown> {
  channel: string;
  data: T;
}
