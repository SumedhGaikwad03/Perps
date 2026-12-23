// Isolated portfolio demo-account constants, helpers, and internal cleanup contracts.

export const DEMO_USER_PREFIX = "demo_" as const;
export const DEMO_INITIAL_MARGIN = "25000" as const;
export const DEMO_JWT_EXPIRES_IN = "8h" as const;
export const DEMO_TTL_MS = 24 * 60 * 60 * 1000;
export const DEMO_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export function isDemoUsername(username: string): boolean {
	return username.startsWith(DEMO_USER_PREFIX);
}

export interface PurgeDemoUserCommand {
	messageType: "PURGE_DEMO_USER";
	userId: string;
}

export interface DemoUserPurgedPayload {
	userId: string;
}
