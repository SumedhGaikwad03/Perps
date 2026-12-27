import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";
import { MM_USER_ID } from "common/rate-limit";
import jwt from "jsonwebtoken";
import {
	resolveWsClientIp,
	WS_MAX_AUTH_FAILURES,
	WS_MAX_CHANNELS_PER_SOCKET,
	WS_MAX_RATE_VIOLATIONS,
	WS_MAX_SOCKETS_PER_IP,
	WS_MESSAGE_BUCKET_CAPACITY,
	WS_MESSAGE_BUCKET_WINDOW_MS,
} from "../src/config";
import { handleWsMessage } from "../src/handlers";
import {
	addIpSocket,
	broadcastForChannel,
	broadcastForUser,
	canAcceptIpSocket,
	channelSubscribers,
	clearSocketSubscriptions,
	ipSockets,
	type SocketData,
	userSockets,
} from "../src/registries";

const TEST_SECRET = "ws-unit-test-secret";

interface MockSocket {
	ws: ServerWebSocket<SocketData>;
	sent: unknown[];
	closedWith: { code?: number; reason?: string } | null;
	setReadyState: (state: number) => void;
}

function createMockSocket(userId?: string): MockSocket {
	const sent: unknown[] = [];
	let readyState = 1;
	let closedWith: { code?: number; reason?: string } | null = null;

	const socket = {
		data: {
			id: crypto.randomUUID(),
			userId,
			subscriptions: new Set<string>(),
		},
		get readyState() {
			return readyState;
		},
		send(payload: string) {
			sent.push(JSON.parse(payload));
		},
		close(code?: number, reason?: string) {
			closedWith = { code, reason };
			readyState = 3;
		},
	};

	return {
		ws: socket as unknown as ServerWebSocket<SocketData>,
		sent,
		get closedWith() {
			return closedWith;
		},
		setReadyState(state: number) {
			readyState = state;
		},
	};
}

describe("apps/ws handlers and registries", () => {
	beforeAll(() => {
		process.env.JWT_SECRET = TEST_SECRET;
	});

	beforeEach(() => {
		channelSubscribers.clear();
		userSockets.clear();
		ipSockets.clear();
		delete process.env.RATE_LIMIT_ENABLED;
	});

	it("responds with pong on ping", () => {
		const { ws, sent } = createMockSocket();
		handleWsMessage(ws, JSON.stringify({ action: "ping" }));
		expect(sent).toEqual([{ type: "pong" }]);
	});

	it("rejects malformed JSON and non-object JSON frames (null, primitives, arrays) without throwing", () => {
		const { ws, sent } = createMockSocket();
		for (const raw of ["not-json", "null", "123", '"hello"', "[]"]) {
			handleWsMessage(ws, raw);
		}
		expect(sent).toEqual(
			Array.from({ length: 5 }, () => ({
				type: "error",
				message: "invalid data format",
			})),
		);
	});

	it("authenticates valid JWTs, rejects invalid/expired tokens, and switches user bindings cleanly", () => {
		const { ws, sent } = createMockSocket();
		const validAlice = jwt.sign({ userId: "alice" }, TEST_SECRET, {
			expiresIn: "1h",
		});
		const validBob = jwt.sign({ userId: "bob" }, TEST_SECRET, {
			expiresIn: "1h",
		});
		const wrongSecret = jwt.sign({ userId: "alice" }, "wrong-secret", {
			expiresIn: "1h",
		});
		const expired = jwt.sign({ userId: "alice" }, TEST_SECRET, {
			expiresIn: "-1s",
		});
		const missingUserId = jwt.sign({ role: "admin" }, TEST_SECRET, {
			expiresIn: "1h",
		});

		for (const token of ["", wrongSecret, expired, missingUserId]) {
			handleWsMessage(ws, JSON.stringify({ action: "auth", token }));
		}
		expect(userSockets.size).toBe(0);

		handleWsMessage(ws, JSON.stringify({ action: "auth", token: validAlice }));
		expect(ws.data.userId).toBe("alice");
		expect(userSockets.get("alice")?.has(ws)).toBe(true);

		// Re-authenticating as Bob must detach Alice's set cleanly
		handleWsMessage(ws, JSON.stringify({ action: "auth", token: validBob }));
		expect(ws.data.userId).toBe("bob");
		expect(userSockets.has("alice")).toBe(false);
		expect(userSockets.get("bob")?.has(ws)).toBe(true);

		broadcastForUser(
			"bob",
			JSON.stringify({ eventType: "ORDER_CANCELLED", orderId: "o1" }),
		);
		expect(sent.at(-1)).toEqual({
			channel: "bob",
			data: { eventType: "ORDER_CANCELLED", orderId: "o1" },
		});
	});

	it("validates subscribe/unsubscribe against MARKET_FEED_PREFIXES and ignores non-market channels", () => {
		const { ws, sent } = createMockSocket();

		handleWsMessage(
			ws,
			JSON.stringify({
				action: "subscribe",
				channels: [
					"depth:BTC_USDC",
					"depth:BTC_USDC",
					"trades:BTC_USDC",
					"markPrice:BTC",
					"alice_private_id",
					"pub:depth:BTC_USDC",
					"depth:",
					":BTC",
					"",
					123,
				],
			}),
		);

		expect(sent[0]).toEqual({
			type: "subscribed",
			channels: ["depth:BTC_USDC", "trades:BTC_USDC", "markPrice:BTC"],
		});
		expect([...ws.data.subscriptions]).toEqual([
			"depth:BTC_USDC",
			"trades:BTC_USDC",
			"markPrice:BTC",
		]);
		expect(channelSubscribers.has("alice_private_id")).toBe(false);
		expect(channelSubscribers.has("pub:depth:BTC_USDC")).toBe(false);

		broadcastForChannel(
			"depth:BTC_USDC",
			JSON.stringify({ bids: [["90000", "1"]], asks: [] }),
		);
		expect(sent[1]).toEqual({
			channel: "depth:BTC_USDC",
			data: { bids: [["90000", "1"]], asks: [] },
		});

		handleWsMessage(
			ws,
			JSON.stringify({
				action: "unsubscribe",
				channels: ["depth:BTC_USDC", "bad:channel"],
			}),
		);
		expect(sent[2]).toEqual({
			type: "unsubscribe",
			channels: ["depth:BTC_USDC"],
		});
		expect(channelSubscribers.has("depth:BTC_USDC")).toBe(false);
		expect(ws.data.subscriptions.has("depth:BTC_USDC")).toBe(false);
	});

	it("returns invalid channels when subscribe/unsubscribe omits array channels", () => {
		const { ws, sent } = createMockSocket();
		handleWsMessage(
			ws,
			JSON.stringify({ action: "subscribe", channels: "depth:BTC_USDC" }),
		);
		handleWsMessage(
			ws,
			JSON.stringify({ action: "unsubscribe", channels: null }),
		);
		expect(sent).toEqual([
			{ type: "error", message: "invalid channels" },
			{ type: "error", message: "invalid channels" },
		]);
	});

	it("cleans up all channel and user registries on disconnect without affecting other sockets", () => {
		const sock1 = createMockSocket();
		const sock2 = createMockSocket();
		const token = jwt.sign({ userId: "alice" }, TEST_SECRET, {
			expiresIn: "1h",
		});

		handleWsMessage(sock1.ws, JSON.stringify({ action: "auth", token }));
		handleWsMessage(sock2.ws, JSON.stringify({ action: "auth", token }));
		handleWsMessage(
			sock1.ws,
			JSON.stringify({
				action: "subscribe",
				channels: ["depth:BTC_USDC", "trades:BTC_USDC"],
			}),
		);
		handleWsMessage(
			sock2.ws,
			JSON.stringify({ action: "subscribe", channels: ["depth:BTC_USDC"] }),
		);

		clearSocketSubscriptions(sock1.ws);

		expect(sock1.ws.data.subscriptions.size).toBe(0);
		expect(sock1.ws.data.userId).toBeUndefined();
		expect(channelSubscribers.has("trades:BTC_USDC")).toBe(false);
		expect(channelSubscribers.get("depth:BTC_USDC")?.size).toBe(1);
		expect(userSockets.get("alice")?.size).toBe(1);

		// Closed socket is skipped while open sibling still receives broadcasts
		sock2.setReadyState(3);
		broadcastForChannel("depth:BTC_USDC", JSON.stringify({ ok: true }));
		expect(
			sock2.sent.filter(
				(m) => (m as { channel?: string }).channel === "depth:BTC_USDC",
			),
		).toEqual([]);

		clearSocketSubscriptions(sock2.ws);
		expect(channelSubscribers.size).toBe(0);
		expect(userSockets.size).toBe(0);
	});

	it("trusts X-Forwarded-For only from loopback proxies and caps concurrent sockets per IP", () => {
		// Spoofed header from a direct public IP must be ignored.
		expect(resolveWsClientIp("198.51.100.5", "203.0.113.9")).toBe(
			"198.51.100.5",
		);
		// Caddy on 127.0.0.1 / ::1 appends real client IP on the right.
		expect(resolveWsClientIp("::ffff:127.0.0.1", "1.2.3.4, 203.0.113.25")).toBe(
			"203.0.113.25",
		);

		const sockets: MockSocket[] = [];
		for (let i = 0; i < WS_MAX_SOCKETS_PER_IP; i++) {
			expect(canAcceptIpSocket("203.0.113.25")).toBe(true);
			const s = createMockSocket();
			addIpSocket("203.0.113.25", s.ws);
			sockets.push(s);
		}
		expect(canAcceptIpSocket("203.0.113.25")).toBe(false);
		// Different IP or exempt bot user remains allowed.
		expect(canAcceptIpSocket("203.0.113.26")).toBe(true);
		expect(canAcceptIpSocket("203.0.113.25", MM_USER_ID)).toBe(true);

		const firstSocket = sockets[0];
		expect(firstSocket).toBeDefined();
		if (firstSocket) {
			clearSocketSubscriptions(firstSocket.ws);
		}
		expect(canAcceptIpSocket("203.0.113.25")).toBe(true);
	});

	it("rate limits message floods per socket while exempting bots and refills smoothly", () => {
		const mock = createMockSocket();
		const t0 = 1_700_000_000_000;

		for (let i = 0; i < WS_MESSAGE_BUCKET_CAPACITY; i++) {
			handleWsMessage(mock.ws, JSON.stringify({ action: "ping" }), t0);
		}
		expect(mock.sent).toHaveLength(WS_MESSAGE_BUCKET_CAPACITY);
		expect(mock.sent.at(-1)).toEqual({ type: "pong" });

		// Repeated flood frames warn first, then close the socket cleanly.
		for (let i = 0; i < WS_MAX_RATE_VIOLATIONS; i++) {
			handleWsMessage(mock.ws, JSON.stringify({ action: "ping" }), t0 + 10);
		}
		expect(mock.sent.at(-1)).toEqual({
			type: "error",
			message: "rate limit exceeded",
		});
		expect(mock.closedWith).toEqual({
			code: 1008,
			reason: "Rate limit exceeded",
		});

		// After window passes on another socket, tokens refill.
		const refilledMock = createMockSocket();
		for (let i = 0; i < WS_MESSAGE_BUCKET_CAPACITY; i++) {
			handleWsMessage(refilledMock.ws, JSON.stringify({ action: "ping" }), t0);
		}
		handleWsMessage(
			refilledMock.ws,
			JSON.stringify({ action: "ping" }),
			t0 + 10,
		);
		expect(refilledMock.sent.at(-1)).toEqual({
			type: "error",
			message: "rate limit exceeded",
		});
		handleWsMessage(
			refilledMock.ws,
			JSON.stringify({ action: "ping" }),
			t0 + WS_MESSAGE_BUCKET_WINDOW_MS,
		);
		expect(refilledMock.sent.at(-1)).toEqual({ type: "pong" });

		// Exempt market maker bot stays unthrottled above capacity.
		const botMock = createMockSocket(MM_USER_ID);
		for (let i = 0; i < WS_MESSAGE_BUCKET_CAPACITY + 10; i++) {
			handleWsMessage(botMock.ws, JSON.stringify({ action: "ping" }), t0);
		}
		expect(botMock.sent).toHaveLength(WS_MESSAGE_BUCKET_CAPACITY + 10);
		expect(botMock.sent.at(-1)).toEqual({ type: "pong" });
	});

	it("closes sockets after excessive invalid auth frames and bounds channel subscriptions", () => {
		const authMock = createMockSocket();
		for (let i = 0; i < WS_MAX_AUTH_FAILURES; i++) {
			handleWsMessage(
				authMock.ws,
				JSON.stringify({ action: "auth", token: "invalid.jwt.token" }),
				1_700_000_000_000 + i * 1000,
			);
		}
		expect(authMock.closedWith).toEqual({
			code: 1008,
			reason: "Too many invalid auth attempts",
		});

		const subMock = createMockSocket();
		const manyChannels = Array.from(
			{ length: WS_MAX_CHANNELS_PER_SOCKET + 1 },
			(_, idx) => `depth:MKT_${idx}`,
		);
		handleWsMessage(
			subMock.ws,
			JSON.stringify({ action: "subscribe", channels: manyChannels }),
		);
		expect(subMock.sent).toEqual([
			{ type: "error", message: "subscription limit exceeded" },
		]);
		expect(subMock.ws.data.subscriptions.size).toBe(0);
	});
});
