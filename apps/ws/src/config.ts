import { normalizeIp } from "common/rate-limit";
import jwt, { type JwtPayload } from "jsonwebtoken";

const parsedPort = Number(process.env.WS_PORT);
export const PORT =
	Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3001;

// Conservative DoS protection limits for single-VM Bun WebSocket gateway.
export const WS_MAX_PAYLOAD_BYTES = 16 * 1024;
export const WS_IDLE_TIMEOUT_SEC = 120;
export const WS_MAX_SOCKETS_PER_IP = 20;
export const WS_MESSAGE_BUCKET_CAPACITY = 30;
export const WS_MESSAGE_BUCKET_WINDOW_MS = 10_000;
export const WS_MAX_RATE_VIOLATIONS = 5;
export const WS_MAX_AUTH_FAILURES = 5;
export const WS_MAX_CHANNELS_PER_SOCKET = 50;

export function isLoopbackIp(ip: string): boolean {
	return ip === "127.0.0.1" || ip === "::1";
}

// Trust X-Forwarded-For only when the TCP peer is loopback (Caddy reverse proxy).
export function resolveWsClientIp(
	remoteIp: string | undefined,
	forwardedForHeader: string | null | undefined,
): string {
	const peerIp = normalizeIp(remoteIp);
	if (isLoopbackIp(peerIp) && forwardedForHeader) {
		const hops = forwardedForHeader
			.split(",")
			.map((part) => normalizeIp(part))
			.filter((part) => part !== "unknown");
		const clientHop = hops.at(-1);
		if (clientHop) return clientHop;
	}
	return peerIp;
}

// Validate lazily on call (and eagerly at server startup) so unit tests can configure JWT_SECRET before execution
export function getJwtSecret(): string {
	const jwtSecret = process.env.JWT_SECRET;
	if (!jwtSecret) {
		throw new Error("JWT_SECRET environment variable is required");
	}
	return jwtSecret;
}

const EXPECTED_JWT_ERRORS = new Set([
	"JsonWebTokenError",
	"TokenExpiredError",
	"NotBeforeError",
]);

// Shared verifier for both HTTP upgrade handshake (?token=...) and in-socket auth messages
export function verifyUserToken(token: string): string | null {
	try {
		const decoded = jwt.verify(token, getJwtSecret()) as JwtPayload;
		return typeof decoded.userId === "string" && decoded.userId
			? decoded.userId
			: null;
	} catch (err) {
		if (!(err instanceof Error) || !EXPECTED_JWT_ERRORS.has(err.name)) {
			console.warn("[WS] Unexpected JWT verification error:", err);
		}
		return null;
	}
}
