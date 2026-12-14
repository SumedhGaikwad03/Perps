import { prisma } from "db";
import type * as Payloads from "common";

export async function handleMarketCreated(
  payload: Payloads.MarketCreatedPayload,
): Promise<void> {
  const { marketId, tickSize, stepSize, symbol, slug, baseToken } = payload;

  await prisma.market.upsert({
    where: { symbol },
    update: { baseToken, tickSize, stepSize },
    create: {
      id: marketId,
      symbol,
      baseToken,
      tickSize,
      stepSize,
      slug: slug.toString(),
    },
  });
}
