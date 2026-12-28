// Server-side Redis Pub/Sub channels & state snapshot hash key builders.

export const MARKET_PUBSUB_PATTERNS: string[] = [
  "pub:depth:*",
  "pub:trades:*",
  "pub:markPrice:*",
];

export const USER_PUBSUB_PATTERN = "pub:user:*" as const;
export const REDIS_HASH_DATA_FIELD = "data" as const;

export const redisStreams = {
  engine: "engine",
  dbEvents: "db-events",
} as const;

export const redisPubChannels = {
  depth: (target: string): `pub:depth:${string}` => `pub:depth:${target}`,
  trades: (target: string): `pub:trades:${string}` => `pub:trades:${target}`,
  markPrice: (target: string): `pub:markPrice:${string}` => `pub:markPrice:${target}`,
  user: (userId: string): `pub:user:${string}` => `pub:user:${userId}`,
  backend: (instanceId: string): `pub:backend:${string}` => `pub:backend:${instanceId}`,
  toWsChannel: (redisChannel: string): string => redisChannel.replace(/^pub:/, ""),
  toUserId: (redisChannel: string): string => redisChannel.replace(/^pub:user:/, ""),
} as const;

export const redisHashKeys = {
  marketDepth: (target: string): `market:${string}:depth` => `market:${target}:depth`,
  marketMarkPrice: (target: string): `market:${string}:markPrice` => `market:${target}:markPrice`,
  marketMarkPrices: "market:markPrices" as const,
  userBalances: (userId: string): `user:${string}:balances` => `user:${userId}:balances`,
  userPositions: (userId: string): `user:${string}:positions` => `user:${userId}:positions`,
  userOpenOrders: (userId: string): `user:${string}:open_orders` => `user:${userId}:open_orders`,
} as const;
