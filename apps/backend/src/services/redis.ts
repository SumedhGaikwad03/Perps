import { createClient } from "redis";
import { getRedisUrl } from "../config";

// shared non-blocking redis client for HTTP route reads (kept separate from loopback pub/sub)
export const redisClient = createClient({
  url: getRedisUrl(),
});

redisClient.on("error", (err) => {
  console.error("[Backend Redis] Client error:", err);
});

export async function connectRedis(): Promise<void> {
  if (!redisClient.isOpen) {
    await redisClient.connect();
  }
}

export async function closeRedisClient(conn: {
  isOpen: boolean;
  quit(): Promise<unknown>;
  disconnect(): unknown;
}): Promise<void> {
  if (!conn.isOpen) return;
  try {
    await conn.quit();
  } catch {
    conn.disconnect();
  }
}

export async function closeRedis(): Promise<void> {
  await closeRedisClient(redisClient);
}

// parses cached redis json safely so malformed entries or non-object scalars never crash route handlers
export function safeJsonParse<T extends object>(
  raw: string | null | undefined,
  guard?: (value: Record<string, unknown>) => boolean,
): T | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    if (guard && !guard(parsed as Record<string, unknown>)) {
      return null;
    }
    return parsed as T;
  } catch (err) {
    console.warn("[Backend Redis] Failed to parse cached JSON:", err);
    return null;
  }
}
