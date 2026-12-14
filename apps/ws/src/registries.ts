import type { ServerWebSocket } from "bun";
import type { WsServerMessage } from "common";
import type { SocketData } from "./types";

// channel -> set of sockets listening to that market feed (e.g. depth:BTC_USD_PERP)
// lets us push ticks straight to subscribers without scanning every connected user
export const channelSubscribers = new Map<string, Set<ServerWebSocket<SocketData>>>();

// userId -> set of authenticated sockets belonging to that user (supports multiple tabs or bots)
// used to route private fills, cancels, and balance snapshots only to the right user
export const userSockets = new Map<string, Set<ServerWebSocket<SocketData>>>();

// shared guard so we never call ws.send on a closing or closed socket (e.g. after an async await)
export function sendJson(ws: ServerWebSocket<SocketData>, data: WsServerMessage): void {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(data));
  }
}
// attach a socket to a user's private set; 
// if it was authed as someone else before, clean up the old link first
export function addUserSocket(userId: string, ws: ServerWebSocket<SocketData>): void {
  if (ws.data.userId && ws.data.userId !== userId) {
    removeUserSocket(ws.data.userId, ws);
  }
  ws.data.userId = userId;
  let sockets = userSockets.get(userId);
  if (!sockets) {
    sockets = new Set();
    userSockets.set(userId, sockets);
  }
  sockets.add(ws);
}

// remove a socket from a user's set and delete the user key when no sockets remain
export function removeUserSocket(userId: string, ws: ServerWebSocket<SocketData>): void {
  const sockets = userSockets.get(userId);
  if (!sockets) return;

  sockets.delete(ws);
  if (sockets.size === 0) {
    userSockets.delete(userId);
  }
}

// register a socket on a public channel so it receives broadcasts for that feed
export function addChannelSubscriber(channel: string, ws: ServerWebSocket<SocketData>): void {
  let clients = channelSubscribers.get(channel);
  if (!clients) {
    clients = new Set();
    channelSubscribers.set(channel, clients);
  }
  clients.add(ws);
  ws.data.subscriptions.add(channel);
}

// remove a socket from a public channel and drop the empty set so disconnected channels dont linger in ram
export function removeChannelSubscriber(
  channel: string,
  ws: ServerWebSocket<SocketData>,
): void {
  ws.data.subscriptions.delete(channel);
  const clients = channelSubscribers.get(channel);
  if (!clients) return;

  clients.delete(ws);
  if (clients.size === 0) {
    channelSubscribers.delete(channel);
  }
}

function sendToOpenSockets(
  sockets: Set<ServerWebSocket<SocketData>> | undefined,
  channelLabel: string,
  rawMessage: string,
  logTag: string,
): void {
  // exit early if nobody is listening so we dont waste cpu parsing json for an empty room
  if (!sockets || sockets.size === 0) return;

  let payload: string;
  try {
    payload = JSON.stringify({
      channel: channelLabel,
      data: JSON.parse(rawMessage),
    });
  } catch (err) {
    console.error(`[WS] Invalid JSON on ${logTag}:`, err);
    return;
  } 

  for (const ws of sockets) {
    // readyState === 1 means the socket is open and ready to receive frames
    if (ws.readyState === 1) {
      ws.send(payload);
    }
  }
}

// serialize once and push a market update to every open socket subscribed to that channel
export function broadcastForChannel(channel: string, rawMessage: string): void {
  sendToOpenSockets(
    channelSubscribers.get(channel),
    channel,
    rawMessage,
    `pub:${channel}`,
  );
}

// serialize once and push a private event to all open sockets belonging to that userId

export function broadcastForUser(userId: string, rawMessage: string): void {
  sendToOpenSockets(
    userSockets.get(userId),
    userId,
    rawMessage,
    `pub:user:${userId}`,
  );
}
