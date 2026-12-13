import { createClient } from "redis";

// redis requires a dedicated connection in pubsub mode, so we keep subscriber and hash reader separate
export const subscriber = createClient();
export const redisReader = createClient();

// attach error listeners so temporary redis hiccups log instead of crashing the ws process
subscriber.on("error", (err) => {
  console.error("[WS] Redis subscriber error:", err);
});

redisReader.on("error", (err) => {
  console.error("[WS] Redis reader error:", err);
});

// connect both clients on startup before accepting websocket traffic
export async function connectRedis(): Promise<void> {
  await Promise.all([subscriber.connect(), redisReader.connect()]);
  console.log("connected to redis pub sub and reader");
}
