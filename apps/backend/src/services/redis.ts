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

// parses cached redis json safely so malformed entries never crash route handlers
export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn("[Backend Redis] Failed to parse cached JSON:", err);
    return null;
  }
}
