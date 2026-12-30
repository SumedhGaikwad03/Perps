import type { ServerWebSocket } from "bun";
import {
	isExemptBotUser,
	isRateLimitEnabled,
	type TokenBucketState,
} from "common/rate-limit";
import type { WsServerMessage } from "common/ws";
import { WS_MAX_SOCKETS_PER_IP } from "./config";

// Per-connection state stored on Bun's ServerWebSocket.data
export interface SocketData {
	id: string;
	userId?: string;
	clientIp?: string;
	subscriptions: Set<string>;
	msgBucket?: TokenBucketState;
	rateViolations?: number;
	authFailures?: number;
}

// channel -> set of sockets listening to that market feed (e.g. depth:BTC_USD_PERP)
export const channelSubscribers = new Map<
	string,
	Set<ServerWebSocket<SocketData>>
>();

// userId -> set of authenticated sockets belonging to that user (supports multiple tabs or bots)
export const userSockets = new Map<string, Set<ServerWebSocket<SocketData>>>();

// clientIp -> active WebSocket connections for per-IP connection capping
export const ipSockets = new Map<string, Set<ServerWebSocket<SocketData>>>();

export function canAcceptIpSocket(clientIp: string, userId?: string): boolean {
	if (!isRateLimitEnabled() || isExemptBotUser(userId)) {
		return true;
	}
	const existing = ipSockets.get(clientIp);
	return (existing?.size ?? 0) < WS_MAX_SOCKETS_PER_IP;

}

// 
export function addIpSocket(
	clientIp: string,
	ws: ServerWebSocket<SocketData>,
): void {

	ws.data.clientIp = clientIp;
	let sockets = ipSockets.get(clientIp);

	if(!sockets) {
		sockets = new Set();
		ipSockets.set(clientIp, sockets);
	}

	sockets.add(ws); 

}

export function removeIpSocket(ws: ServerWebSocket<SocketData>): void {
	const clientIp = ws.data.clientIp;
	if (!clientIp) return;

	const sockets = ipSockets.get(clientIp);
	if (!sockets) return;

	sockets.delete(ws);
	if (sockets.size === 0) {
		ipSockets.delete(clientIp);
	}
}

// Shared guard so we never call ws.send on a closing or closed socket
export function sendJson(
	ws: ServerWebSocket<SocketData>,
	data: WsServerMessage,
): void {
	if (ws.readyState === 1) {
		ws.send(JSON.stringify(data));
	}
}

// Attach a socket to a user's private set; clean up prior binding if switching users
export function addUserSocket(
	userId: string,
	ws: ServerWebSocket<SocketData>,
): void {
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

// Remove a socket from a user's set and delete the user key when no sockets remain
export function removeUserSocket(
	userId: string,
	ws: ServerWebSocket<SocketData>,
): void {
	const sockets = userSockets.get(userId);
	if (!sockets) return;

	sockets.delete(ws);
	if (sockets.size === 0) {
		userSockets.delete(userId);
	}
}

// Register a socket on a public channel so it receives broadcasts for that feed
export function addChannelSubscriber(
	channel: string,
	ws: ServerWebSocket<SocketData>,
): void {
	let clients = channelSubscribers.get(channel);
	if (!clients) {
		clients = new Set();
		channelSubscribers.set(channel, clients);
	}
	clients.add(ws);
	ws.data.subscriptions.add(channel);
}

// Remove a socket from a public channel and drop the empty set so disconnected channels don't linger in RAM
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

// Clean up all channel and private-user registrations when a socket closes
export function clearSocketSubscriptions(
	ws: ServerWebSocket<SocketData>,
): void {
	for (const ch of ws.data.subscriptions) {
		removeChannelSubscriber(ch, ws);
	}
	if (ws.data.userId) {
		removeUserSocket(ws.data.userId, ws);
		ws.data.userId = undefined;
	}
	removeIpSocket(ws);
}

function sendToOpenSockets(
	sockets: Set<ServerWebSocket<SocketData>> | undefined,
	channelLabel: string,
	rawMessage: string,
	logTag: string,
): void {
	// Exit early if nobody is listening so we don't waste CPU parsing JSON for an empty room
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
		if (ws.readyState === 1) {
			ws.send(payload);
		}
	}
}

// Serialize once and push a market update to every open socket subscribed to that channel
export function broadcastForChannel(channel: string, rawMessage: string): void {
	sendToOpenSockets(
		channelSubscribers.get(channel),
		channel,
		rawMessage,
		`pub:${channel}`,
	);
}

// Serialize once and push a private event to all open sockets belonging to that userId
export function broadcastForUser(userId: string, rawMessage: string): void {
	sendToOpenSockets(
		userSockets.get(userId),
		userId,
		rawMessage,
		`pub:user:${userId}`,
	);
}
