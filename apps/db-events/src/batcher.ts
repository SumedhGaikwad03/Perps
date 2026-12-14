import type * as Payloads from "common";
import {
  handlePositionUpdated,
  handleWalletUpdate,
  isDbEventType,
  processEvent,
} from "./handlers";
import type { CoalescedEntry, StreamMessageEntry } from "./types";

// Coalesces high-frequency wallet/position snapshots per batch, runs structural DB writes,
// and returns only the Redis entry IDs whose Postgres persistence succeeded.
export async function processStreamBatch(
  entries: StreamMessageEntry[],
): Promise<string[]> {
  const ackIds: string[] = [];

  // Keep supersededIds attached until the winning upsert commits so nothing gets acked early if DB fails.
  const walletLatest = new Map<
    string,
    CoalescedEntry<Payloads.WalletTransactionPayload>
  >();
  const positionLatest = new Map<
    string,
    CoalescedEntry<Payloads.PositionUpdatePayload>
  >();

  for (const entry of entries) {
    const eventType = entry.message.eventType;
    const payloadString = entry.message.payload;

    if (!eventType || !payloadString) {
      console.log("The received payload is not in the correct form ");
      ackIds.push(entry.id);
      continue;
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(payloadString);
    } catch (parseErr) {
      console.error(`[db-worker] bad json on ${entry.id}:`, parseErr);
      ackIds.push(entry.id);
      continue;
    }

    if (typeof parsedRaw !== "object" || parsedRaw === null) {
      ackIds.push(entry.id);
      continue;
    }

    if (eventType === "WALLET_UPDATE") {
      const payload = parsedRaw as Payloads.WalletTransactionPayload;
      const prev = walletLatest.get(payload.userId);
      const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
      walletLatest.set(payload.userId, { id: entry.id, supersededIds, payload });
      continue;
    }

    if (eventType === "POSITION_UPDATED") {
      const payload = parsedRaw as Payloads.PositionUpdatePayload;
      const posKey = `${payload.userId}:${payload.marketId}`;
      const prev = positionLatest.get(posKey);
      const supersededIds = prev ? [...prev.supersededIds, prev.id] : [];
      positionLatest.set(posKey, { id: entry.id, supersededIds, payload });
      continue;
    }

    if (!isDbEventType(eventType)) {
      console.warn(`[db-worker], this event ${eventType} is not supported`);
      ackIds.push(entry.id);
      continue;
    }

    // Drop any earlier stale POSITION_UPDATED from this batch when liquidation/bankruptcy happens later,
    // holding its IDs until the wipe commits.
    let liquidatedStaleIds: string[] = [];
    if (
      eventType === "POSITION_LIQUIDATED" ||
      eventType === "POSITION_BANKRUPT"
    ) {
      const { userId, marketId } = parsedRaw as {
        userId: string;
        marketId: string;
      };
      const posKey = `${userId}:${marketId}`;
      const stalePos = positionLatest.get(posKey);
      if (stalePos) {
        liquidatedStaleIds = [...stalePos.supersededIds, stalePos.id];
        positionLatest.delete(posKey);
      }
    }

    try {
      await processEvent(
        eventType,
        parsedRaw as Payloads.DbEventPayloadMap[typeof eventType],
      );
      ackIds.push(entry.id, ...liquidatedStaleIds);
    } catch (dbError) {
      console.error(
        `Db-worker is not working in the event ${eventType} with the id as ${entry.id}, the error is \n`,
        dbError,
      );
    }
  }

  // Flush final wallet and position snapshots concurrently once structural events succeed.
  await Promise.all([
    ...Array.from(walletLatest.values()).map(
      async ({ id, supersededIds, payload }) => {
        try {
          await handleWalletUpdate(payload);
          ackIds.push(id, ...supersededIds);
        } catch (err) {
          console.error(`[db-worker] WALLET_UPDATE failed (${id}):`, err);
        }
      },
    ),
    ...Array.from(positionLatest.values()).map(
      async ({ id, supersededIds, payload }) => {
        try {
          await handlePositionUpdated(payload);
          ackIds.push(id, ...supersededIds);
        } catch (err) {
          console.error(`[db-worker] POSITION_UPDATED failed (${id}):`, err);
        }
      },
    ),
  ]);

  return ackIds;
}
