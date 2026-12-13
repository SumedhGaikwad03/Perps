import { subscriber } from "./redis";
import {
  broadcastToChannel,
  broadcastToUser,
  channelSubscriber,
} from "./registries";

// tracks in-flight redis subscribe calls so concurrent clients on a fresh channel share one subscription
const pendingSubscriptions = new Map<string, Promise<void>>();

// makes sure redis pubsub is listening on pub:<channel> before sockets start expecting live ticks
export async function ensureRedisSubscription(channel: string): Promise<void> {
  if (channelSubscriber.has(channel)) return;

  const existingPending = pendingSubscriptions.get(channel);
  if (existingPending) {
    await existingPending;
    return;
  }

  const subPromise = (async () => {
    channelSubscriber.set(channel, new Set());
    try {
      await subscriber.subscribe(`pub:${channel}`, (rawMessage) => {
        broadcastToChannel(channel, rawMessage);
      });
    } catch (err) {
      // clean up empty set on failure so the next client can retry subscribing cleanly
      channelSubscriber.delete(channel);
      throw err;
    } finally {
      pendingSubscriptions.delete(channel);
    }
  })();

  pendingSubscriptions.set(channel, subPromise);
  await subPromise;
}

// drop the redis subscription once the last socket leaves a public channel so we dont leak unused listeners
export async function unsubscribeRedisChannel(channel: string): Promise<void> {
  try {
    await subscriber.unsubscribe(`pub:${channel}`);
  } catch (err) {
    console.error(`[WS] Failed to unsubscribe from pub:${channel}:`, err);
  }
}

// pSubscribe listens to all private user channels at once and routes each message to that user's sockets
export async function startUserPubSub(): Promise<void> {
  await subscriber.pSubscribe("pub:user:*", (message, channel) => {
    const userId = channel.replace("pub:user:", "");
    broadcastToUser(userId, message);
  });
}
