import { createClient } from "redis";

// redis requires a dedicated connection in pubsub mode, so we keep subscriber and hash reader separate
export const subscriber = createClient();
export const redisReader = createClient();

// connect both clients on startup before accepting websocket traffic
export async function connectRedis(): Promise<void> {
  await Promise.all([subscriber.connect(), redisReader.connect()]);
  console.log("connected to redis pub sub and reader");
}
