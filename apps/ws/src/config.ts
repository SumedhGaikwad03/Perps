import jwt, { type JwtPayload } from "jsonwebtoken";

const parsedPort = Number(process.env.WS_PORT);
export const PORT =
	Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3001;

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
