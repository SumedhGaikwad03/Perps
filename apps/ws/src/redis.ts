import { getRedisUrl } from "common/env";
import {
	MARKET_PUBSUB_PATTERNS,
	redisPubChannels,
	USER_PUBSUB_PATTERN,
} from "common/redis";
import { createClient } from "redis";
import { broadcastForChannel, broadcastForUser } from "./registries";

// Dedicated Redis connection in Pub/Sub mode (ws gateway is stateless fan-out only)
export const subscriber = createClient({ url: getRedisUrl() });

// Attach error listener so temporary Redis hiccups log instead of crashing the ws process
subscriber.on("error", (err) => {
	console.error("[WS] Redis subscriber error:", err);
});

// Connect and subscribe once on startup instead of dynamically per client to avoid connect/subscribe races
export async function connectRedisPubSub(): Promise<void> {
	await subscriber.connect();
	console.log("connected to redis pub sub");

	await subscriber.pSubscribe(
		MARKET_PUBSUB_PATTERNS,
		(message, redisChannel) => 
			{ 
			const channel = redisPubChannels.toWsChannel(redisChannel);
			broadcastForChannel(channel, message);
		},
	);

	await subscriber.pSubscribe(USER_PUBSUB_PATTERN, (message, redisChannel) => {
		const userId = redisPubChannels.toUserId(redisChannel);
		broadcastForUser(userId, message);
	});
}

export async function closeRedis(): Promise<void> {
	if (!subscriber.isOpen) return;
	try {
		await subscriber.quit();
	} catch {
		subscriber.disconnect();
	}
}
