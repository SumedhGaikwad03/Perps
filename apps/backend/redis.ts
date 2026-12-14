import { createClient } from "redis";

// Shared non-blocking Redis client for backend HTTP route reads (kept separate from loopback's blocking stream reader).
export const redisClient = createClient({
  url: process.env.REDIS_URL,
});

redisClient.on("error", (err) => {
  console.error("[Backend Redis] Client error:", err);
});

redisClient.connect().catch((err) => {
  console.error("[Backend Redis] Connection error:", err);
});

// Parses cached Redis JSON strings safely so a malformed value never crashes a route handler.
export function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn("[Backend Redis] Failed to parse cached JSON:", err);
    return null;
  }
}
