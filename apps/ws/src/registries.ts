import type { ServerWebSocket } from "bun";
import type { SocketData } from "./types";

// channel -> set of sockets listening to that market feed (e.g. depth:BTC_USD_PERP)
// lets us push ticks straight to subscribers without scanning every connected user
export const channelSubscriber = new Map<string, Set<ServerWebSocket<SocketData>>>();

// userId -> set of authenticated sockets belonging to that user (supports multiple tabs or bots)
// used to route private fills, cancels, and balance snapshots only to the right user
export const userSocket = new Map<string, Set<ServerWebSocket<SocketData>>>();

// attach a socket to a user's private set; if it was authed as someone else before, clean up the old link first
export function addUserSocket(userId: string, ws: ServerWebSocket<SocketData>): void {
  if (ws.data.userId && ws.data.userId !== userId) {
    removeUserSocket(ws.data.userId, ws);
  }

  ws.data.userId = userId;
  let sockets = userSocket.get(userId);
  if (!sockets) {
    sockets = new Set();
    userSocket.set(userId, sockets);
  }
  sockets.add(ws);
}

// remove a socket from a user's set and delete the user key when no sockets remain
export function removeUserSocket(userId: string, ws: ServerWebSocket<SocketData>): void {
  const sockets = userSocket.get(userId);
  if (!sockets) return;

  sockets.delete(ws);
  if (sockets.size === 0) {
    userSocket.delete(userId);
  }
}

// register a socket on a public channel so it receives broadcasts for that feed
export function addChannelSubscriber(channel: string, ws: ServerWebSocket<SocketData>): void {
  let clients = channelSubscriber.get(channel);
  if (!clients) {
    clients = new Set();
    channelSubscriber.set(channel, clients);
  }
  clients.add(ws);
  ws.data.subscriptions.add(channel);
}

// remove a socket from a public channel; returns true if no subscribers are left on that channel
export function removeChannelSubscriber(
  channel: string,
  ws: ServerWebSocket<SocketData>,
): boolean {
  ws.data.subscriptions.delete(channel);
  const clients = channelSubscriber.get(channel);
  if (!clients) return false;

  clients.delete(ws);
  if (clients.size === 0) {
    channelSubscriber.delete(channel);
    return true;
  }
  return false;
}

// serialize once and push to every open socket subscribed to a public channel
export function broadcastToChannel(channel: string, rawMessage: string): void {
  const clients = channelSubscriber.get(channel);
  if (!clients || clients.size === 0) return;

  let payload: string;
  try {
    payload = JSON.stringify({
      channel,
      data: JSON.parse(rawMessage),
    });
  } catch (err) {
    console.error(`[WS] Invalid JSON on pub:${channel}:`, err);
    return;
  }

  for (const ws of clients) {
    // readyState === 1 means the socket is open and ready to receive frames
    if (ws.readyState === 1) {
      ws.send(payload);
    }
  }
}

// serialize once and push a private event to all open sockets for that userId
export function broadcastToUser(userId: string, rawMessage: string): void {
  const sockets = userSocket.get(userId);
  if (!sockets || sockets.size === 0) return;

  let payload: string;
  try {
    payload = JSON.stringify({
      channel: userId,
      data: JSON.parse(rawMessage),
    });
  } catch (err) {
    console.error(`[WS] Invalid JSON on pub:user:${userId}:`, err);
    return;
  }

  for (const ws of sockets) {
    if (ws.readyState === 1) {
      ws.send(payload);
    }
  }
}
