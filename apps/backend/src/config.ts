

import {
  DEFAULT_REDIS_URL,
  getJwtSecret,
  getRedisUrl,
  getRequiredEnv,
} from "common/env";
import { redisStreams } from "common/redis";

export { DEFAULT_REDIS_URL, getJwtSecret, getRedisUrl };

export const DEFAULT_PORT = 3000;
export const LOOPBACK_TIMEOUT_MS = 10_000;
export const SHUTDOWN_DRAIN_TIMEOUT_MS = LOOPBACK_TIMEOUT_MS + 1_000;
export const MAX_PENDING_LOOPBACK = 500;
export const JSON_BODY_LIMIT = "32kb";
export const ENGINE_STREAM_KEY = redisStreams.engine;
export const TRADE_HISTORY_LIMIT = 50;

export function getPort(): number {
  const rawPort = process.env.PORT?.trim();
  if (!rawPort) return DEFAULT_PORT;

  const parsedPort = Number(rawPort);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(`Invalid PORT environment variable: ${rawPort}`);
  }
  return parsedPort;
}

export function getCorsOrigins(): string[] {
  return process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(",")
        .map((origin) => origin.trim())
        .filter(Boolean)
    : [];
}

export function getAdminSecret(): string {
  return getRequiredEnv("ADMIN_SECRET");
}
