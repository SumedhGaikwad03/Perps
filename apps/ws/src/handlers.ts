import type { ServerWebSocket } from "bun";
import {
	isExemptBotUser,
	isRateLimitEnabled,
	stepTokenBucket,
} from "common/rate-limit";
import {
	MARKET_FEED_PREFIXES,
	type MarketFeedPrefix,
	type WsClientMessage,
} from "common/ws";
import {
	verifyUserToken,
	WS_MAX_AUTH_FAILURES,
	WS_MAX_CHANNELS_PER_SOCKET,
	WS_MAX_RATE_VIOLATIONS,
	WS_MESSAGE_BUCKET_CAPACITY,
	WS_MESSAGE_BUCKET_WINDOW_MS,
} from "./config";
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

function consumeSocketMessageToken(
	ws: ServerWebSocket<SocketData>,
	nowMs: number,
): boolean {
	if (!isRateLimitEnabled() || isExemptBotUser(ws.data.userId)) {
		return true;
	}

	const step = stepTokenBucket(
		ws.data.msgBucket,
		WS_MESSAGE_BUCKET_CAPACITY,
		WS_MESSAGE_BUCKET_WINDOW_MS,
		nowMs,
	);
	ws.data.msgBucket = step.nextState;
	return step.allowed;
}

// Handle heartbeat ping, in-socket JWT auth, and validated market channel subscribe/unsubscribe commands
export function handleWsMessage(
	ws: ServerWebSocket<SocketData>,
	rawMessage: string | Buffer,
	nowMs = Date.now(),
): void {
	if (!consumeSocketMessageToken(ws, nowMs)) {
		const nextViolations = (ws.data.rateViolations ?? 0) + 1;
		ws.data.rateViolations = nextViolations;
		sendJson(ws, { type: "error", message: "rate limit exceeded" });
		if (nextViolations >= WS_MAX_RATE_VIOLATIONS) {
			ws.close?.(1008, "Rate limit exceeded");
		}
		return;
	}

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
		const tokenUserId =
			typeof data.token === "string" && data.token
				? verifyUserToken(data.token)
				: null;

		if (!tokenUserId) {
			const nextFailures = (ws.data.authFailures ?? 0) + 1;
			ws.data.authFailures = nextFailures;
			sendJson(ws, { type: "error", message: "token not valid" });
			if (isRateLimitEnabled() && nextFailures >= WS_MAX_AUTH_FAILURES) {
				ws.close?.(1008, "Too many invalid auth attempts");
			}
			return;
		}

		ws.data.authFailures = 0;
		addUserSocket(tokenUserId, ws);
		sendJson(ws, { type: "authenticated", userId: tokenUserId });
		return;
	}

	if (data.action === "subscribe") {
		if (!Array.isArray(data.channels)) {
			sendJson(ws, { type: "error", message: "invalid channels" });
			return;
		}
		const validChannels = extractValidChannels(data.channels);
		if (isRateLimitEnabled() && !isExemptBotUser(ws.data.userId)) {
			let newCount = 0;
			for (const ch of validChannels) {
				if (!ws.data.subscriptions.has(ch)) {
					newCount += 1;
				}
			}
			if (ws.data.subscriptions.size + newCount > WS_MAX_CHANNELS_PER_SOCKET) {
				sendJson(ws, { type: "error", message: "subscription limit exceeded" });
				return;
			}
		}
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
