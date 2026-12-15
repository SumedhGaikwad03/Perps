import type { ServerWebSocket } from "bun";
import {
	MARKET_FEED_PREFIXES,
	type MarketFeedPrefix,
	type WsClientMessage,
} from "common";
import { verifyUserToken } from "./config";
import {
	addChannelSubscriber,
	addUserSocket,
	removeChannelSubscriber,
	type SocketData,
	sendJson,
} from "./registries";

function isValidMarketChannel(ch: unknown): ch is string {
	if (typeof ch !== "string") return false;
	const colonIdx = ch.indexOf(":");
	if (colonIdx <= 0 || colonIdx === ch.length - 1) return false;
	const prefix = ch.slice(0, colonIdx);
	return MARKET_FEED_PREFIXES.includes(prefix as MarketFeedPrefix);
}

function extractValidChannels(channels: unknown[]): string[] {
	const unique = new Set<string>();
	for (const ch of channels) {
		if (isValidMarketChannel(ch)) {
			unique.add(ch);
		}
	}
	return [...unique];
}

// Handle heartbeat ping, in-socket JWT auth, and validated market channel subscribe/unsubscribe commands
export function handleWsMessage(
	ws: ServerWebSocket<SocketData>,
	rawMessage: string | Buffer,
): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawMessage.toString());
	} catch {
		sendJson(ws, { type: "error", message: "invalid data format" });
		return;
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		sendJson(ws, { type: "error", message: "invalid data format" });
		return;
	}

	const data = parsed as Partial<WsClientMessage>;

	if (data.action === "ping") {
		sendJson(ws, { type: "pong" });
		return;
	}

	if (data.action === "auth") {
		if (typeof data.token !== "string" || !data.token) {
			sendJson(ws, { type: "error", message: "token not valid" });
			return;
		}

		const userId = verifyUserToken(data.token);
		if (!userId){
			sendJson(ws, { type: "error", message: "token not valid" });
			return;
		}

		addUserSocket(userId, ws);
		sendJson(ws, { type: "authenticated", userId });
		return;	
	}

	if (data.action === "subscribe") {
		if (!Array.isArray(data.channels)) {
			sendJson(ws, { type: "error", message: "invalid channels" });
			return;
		}
		const validChannels = extractValidChannels(data.channels);
		for (const ch of validChannels) {
			addChannelSubscriber(ch, ws);
		}
		sendJson(ws, { type: "subscribed", channels: validChannels });
		return;
	}

	if (data.action === "unsubscribe") {
		if (!Array.isArray(data.channels)) {
			sendJson(ws, { type: "error", message: "invalid channels" });
			return;
		}
		const validChannels = extractValidChannels(data.channels);
		for (const ch of validChannels) {
			removeChannelSubscriber(ch, ws);
		}
		// Wire string "unsubscribe" is preserved per packages/common/ws-protocol.ts
		sendJson(ws, { type: "unsubscribe", channels: validChannels });
		return;
	}

	sendJson(ws, { type: "error", message: "unsupported action" });
}
