import { createClient } from "redis";

// Dedicated Redis connection in Pub/Sub mode (ws gateway is stateless fan-out only)
export const subscriber = createClient({ url: process.env.REDIS_URL });

// Attach error listener so temporary Redis hiccups log instead of crashing the ws process
subscriber.on("error", (err) => {
  console.error("[WS] Redis subscriber error:", err);
});

// Connect subscriber before accepting WebSocket traffic
export async function connectRedis(): Promise<void> {
  await subscriber.connect();
  console.log("connected to redis pub sub");
}
