import jwt from "jsonwebtoken";

export const API_BASE_URL =
	process.env.BACKEND_URL || "http://localhost:3000/api/v1";
export const WS_URL = process.env.WS_URL || "ws://localhost:3001";

export const MM_USER_ID = "bot_market_maker";
export const TAKER_USER_ID = "bot_retail_taker";

// Validate lazily so unit tests can import modules before configuring JWT_SECRET
export function getJwtSecret(): string {
	const jwtSecret = process.env.JWT_SECRET;
	if (!jwtSecret) {
		throw new Error("JWT_SECRET environment variable is required");
	}
	return jwtSecret;
}

export function getBotTokens(): { mmToken: string; takerToken: string } {
	const secret = getJwtSecret();
	return {
		mmToken: jwt.sign({ userId: MM_USER_ID }, secret, { expiresIn: "3650d" }),
		takerToken: jwt.sign({ userId: TAKER_USER_ID }, secret, {
			expiresIn: "3650d",
		}),
	};
}

export const MM_CONFIG = {
	levels: 7,
	baseSpreadPercent: 0.0008,
	levelSpacing: 0.0004,
	requoteDriftThreshold: 0.0006, // 6 bps drift threshold so tiny micro-wiggles don't churn Postgres
	requoteIntervalMs: 3000,
	healthCheckIntervalMs: 15_000,
	reconcileIntervalMs: 60_000,
	minAvailableBalances: 500_000,
	refillAmount: 5_000_000,
	maxInventoryQty: 75,
};

export const TAKER_CONFIG = {
	minIntervalMs: 900,
	maxIntervalMs: 1800,
	minQty: 0.018,
	maxQty: 0.072,
	burstProbability: 0.15,
	healthCheckIntervalMs: 15_000,
};
