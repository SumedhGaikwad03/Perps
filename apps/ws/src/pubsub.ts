import { subscriber } from "./redis";
import { broadcastForChannel, broadcastForUser } from "./registries";

const MARKET_PATTERNS = ["pub:depth:*", "pub:trades:*", "pub:markPrice:*"];

// subscribe once on startup instead of dynamically per client so there are no race conditions on connect
export async function startRedisPubSub(): Promise<void> {
  // market feeds: strip "pub:" prefix (e.g. "pub:depth:BTC_USD_PERP" -> "depth:BTC_USD_PERP") and fan out to subscribers
  await subscriber.pSubscribe(MARKET_PATTERNS, (message, redisChannel) => {
    const channel = redisChannel.replace(/^pub:/, "");
    broadcastForChannel(channel, message);
  });

  // private user events: route fills, cancels, and snapshots only to sockets authenticated as that userId
  await subscriber.pSubscribe("pub:user:*", (message, redisChannel) => {
    const userId = redisChannel.replace(/^pub:user:/, "");
    broadcastForUser(userId, message);
  });
}
