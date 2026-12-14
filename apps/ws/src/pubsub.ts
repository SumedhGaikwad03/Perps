import {
  MARKET_PUBSUB_PATTERNS,
  USER_PUBSUB_PATTERN,
  redisPubChannels,
} from "common";
import { subscriber } from "./redis";
import { broadcastForChannel, broadcastForUser } from "./registries";

// subscribe once on startup instead of dynamically per client so there are no race conditions on connect
export async function startRedisPubSub(): Promise<void> {
  // market feeds: pass listener callback so Redis invokes it for every pub:depth:*, pub:trades:*, pub:markPrice:* message
  await subscriber.pSubscribe(MARKET_PUBSUB_PATTERNS, (message, redisChannel) => {
    const channel = redisPubChannels.toWsChannel(redisChannel);
    broadcastForChannel(channel, message);
  });

  // private user events: route fills, cancels, and snapshots only to sockets authenticated as that userId
  await subscriber.pSubscribe(USER_PUBSUB_PATTERN, (message, redisChannel) => {
    const userId = redisPubChannels.toUserId(redisChannel);
    broadcastForUser(userId, message);
  });
}
