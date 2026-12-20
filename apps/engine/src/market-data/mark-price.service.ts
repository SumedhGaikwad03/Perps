import {
  type MarkPricePayload,
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  redisPubChannels,
  safeDecimal,
  type toEngine,
} from "common";
import { sweepLiquidations } from "../risk/liquidation";
import { getAllOrderBooks } from "../state/orderbooks";
import { getAllMarkPrices, setMarkPrice } from "../state/prices";
import {
  flushDbEvents,
  publishChannelMessage,
  publisher,
} from "../streams/publisher";
import { ackStreamEntry } from "../streams/replies";
import type { DbEventEntry, EngineAckClient } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";

// Mirror a base token's mark price into Redis hashes and optionally publish live WS tick channels
export function publishMarkPriceToRedis(
  baseToken: string,
  priceStr: string,
  timestamp: number,
  emitPubSub: boolean,
): void {
  if (isEngineReplayMode() || !publisher.isOpen) return;

  publisher
    .hSet(redisHashKeys.marketMarkPrices, baseToken, priceStr)
    .catch(() => {});

  if (emitPubSub) {
    const markPayloadObj: MarkPricePayload = {
      baseToken,
      markPrice: priceStr,
      timestamp,
    };
    publishChannelMessage(
      redisPubChannels.markPrice(baseToken),
      JSON.stringify(markPayloadObj),
      `markPrice:${baseToken}`,
    );
  }

  for (const [mid, book] of getAllOrderBooks()) {
    if (
      book.baseToken &&
      book.baseToken.toUpperCase() === baseToken.toUpperCase()
    ) {
      publisher
        .hSet(redisHashKeys.marketMarkPrice(mid), REDIS_HASH_DATA_FIELD, priceStr)
        .catch(() => {});
      publisher
        .hSet(
          redisHashKeys.marketMarkPrice(book.symbol),
          REDIS_HASH_DATA_FIELD,
          priceStr,
        )
        .catch(() => {});

      if (emitPubSub) {
        const symbolPayloadObj: MarkPricePayload = {
          marketId: mid,
          symbol: book.symbol,
          baseToken,
          markPrice: priceStr,
          timestamp,
        };
        const symbolPayload = JSON.stringify(symbolPayloadObj);
        publishChannelMessage(
          redisPubChannels.markPrice(book.symbol),
          symbolPayload,
          `markPrice:${book.symbol}`,
        );
        publishChannelMessage(
          redisPubChannels.markPrice(mid),
          symbolPayload,
          `markPrice:${mid}`,
        );
      }
    }
  }
}

// Re-sync cached mark price hashes quietly after snapshot restore or catch-up replay
export function syncAllMarkPricesToRedis(): void {
  if (isEngineReplayMode() || !publisher.isOpen) return;
  const now = Date.now();
  for (const [baseToken, priceStr] of getAllMarkPrices()) {
    publishMarkPriceToRedis(baseToken, priceStr, now, false);
  }
}

// Apply a sequenced Binance mark-price tick and sweep any newly under-margined positions in stream order
export async function handleMarkPriceUpdate(
  command: Extract<toEngine, { messageType: "MARK_PRICE_UPDATE" }>,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  const baseToken = command.baseToken?.toUpperCase();
  const dPrice = safeDecimal(command.markPrice);
  if (!baseToken || !dPrice || dPrice.lte(0)) {
    await ackStreamEntry(clientRead, streamEntryId);
    return;
  }

  const priceStr = command.markPrice;
  setMarkPrice(baseToken, priceStr);

  const dbEvents: DbEventEntry[] = [];
  await sweepLiquidations({
    baseToken,
    streamEntryId,
    dbEvents,
  });

  publishMarkPriceToRedis(
    baseToken,
    priceStr,
    command.timestamp || Date.now(),
    true,
  );

  await flushDbEvents(dbEvents);
  await ackStreamEntry(clientRead, streamEntryId);
}
