import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "./generated/prisma";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

let cachedClient: PrismaClient | undefined = globalForPrisma.prisma;

// Initialize lazily so unit tests without DATABASE_URL can import nearby helpers safely.
export function requireDb(): PrismaClient {
  if (cachedClient) {
    return cachedClient;
  }

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("DATABASE_URL is not configured");
  }

  cachedClient = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  // Reuse a single PrismaClient across hot reloads so connection pools don't pile up.
  if (process.env.NODE_ENV !== "production") {
    globalForPrisma.prisma = cachedClient;
  }

  return cachedClient;
}

export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = requireDb();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
  has(_target, prop) {
    return prop in requireDb();
  },
});

export async function disconnectDb(): Promise<void> {
  if (!cachedClient) return;
  await cachedClient.$disconnect();
  cachedClient = undefined;
  if (process.env.NODE_ENV !== "production") {
    globalForPrisma.prisma = undefined;
  }
}

export function isPrismaUniqueError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export { Prisma, PrismaClient };
