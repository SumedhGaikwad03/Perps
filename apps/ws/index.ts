// Main entrypoint for the WebSocket gateway: validates config, wires Redis Pub/Sub, and starts Bun.serve
import { getJwtSecret, PORT, verifyUserToken } from "./src/config";
import { handleWsMessage } from "./src/handlers";
import { closeRedis, connectRedisPubSub } from "./src/redis";
import {
	addUserSocket,
	clearSocketSubscriptions,
	type SocketData,
	sendJson,
} from "./src/registries";

// Fail fast before opening sockets or Redis connections if JWT_SECRET is missing
getJwtSecret();
await connectRedisPubSub();

const server = Bun.serve<SocketData>({
	port: PORT,
	fetch(req, srv) {
		// Extract optional JWT from handshake query (?token=...) so authenticated clients hydrate on open
		const url = new URL(req.url);
		const token = url.searchParams.get("token");
		const userId = token ? (verifyUserToken(token) ?? undefined) : undefined;

		const upgraded = srv.upgrade(req, {
			data: {
				id: crypto.randomUUID(),
				userId,
				subscriptions: new Set<string>(),
			},
		});

		return upgraded
			? undefined
			: new Response("WebSocket upgrade failed", { status: 404 });
	},

	websocket: {
		open(ws) {
			if (ws.data.userId) {
				addUserSocket(ws.data.userId, ws);
			}
			sendJson(ws, { type: "connected", id: ws.data.id });
		},

		message(ws, message) {
			handleWsMessage(ws, message);
		},

		close(ws) {
			clearSocketSubscriptions(ws);
		},
	},
});

console.log(`ws gateway listening on ws://localhost:${PORT}`);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`[WS] Received ${signal}, shutting down...`);
	await server.stop();
	await closeRedis();
	process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
