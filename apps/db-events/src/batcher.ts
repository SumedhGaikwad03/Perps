import type * as Payloads from "common/db-events";
import { getErrorMessage } from "common/errors";
import type { Prisma } from "db";
import { coalesceStreamBatch } from "./coalesce";
import { MAX_ENTRY_RETRIES, TX_MAX_WAIT_MS, TX_TIMEOUT_MS } from "./config";
import {
  handlePositionUpdated,
  handleWalletUpdate,
  processEvent,
} from "./handlers";
import type {
  BatchProcessResult,
  CoalescedBatchPlan,
  DbTxRunner,
  ParsedBatchEntry,
  StreamMessageEntry,
} from "./types";

export { coalesceStreamBatch } from "./coalesce";

const TRANSIENT_PRISMA_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2034",
]);

const TRANSIENT_NETWORK_PATTERNS = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "Connection terminated unexpectedly",
  "timeout exceeded",
];

export function isTransientDbError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_PRISMA_CODES.has(code)) {
      return true;
    }
  }
  const msg = getErrorMessage(error);
  return TRANSIENT_NETWORK_PATTERNS.some((pattern) => msg.includes(pattern));
}

// this part pushes the ack for the commits 
function collectCommittedAckIds(plan: CoalescedBatchPlan): string[] {
  const ackIds = [...plan.malformedIds];

  for (const item of plan.structuralEvents) {
    ackIds.push(item.id, ...item.supersededIds);
  }

  for (const pos of plan.positionLatest.values()) {
    ackIds.push(pos.id, ...pos.supersededIds);
  }

  for (const wallet of plan.walletLatest.values()) {
    ackIds.push(wallet.id, ...wallet.supersededIds);
  }

  return ackIds;

}

// executes structural events first, then final coalesced position and wallet snapshots inside one tx
export async function persistBatch(
  db: DbTxRunner,
  plan: CoalescedBatchPlan,
): Promise<string[]> {
  if (plan.validEntries.length === 0) {
    return [...plan.malformedIds];
  }

  await db.$transaction(
    async (tx: Prisma.TransactionClient) => {
      for (const item of plan.structuralEvents) {
        await processEvent(
          tx,
          item.eventType,
          item.payload as Payloads.DbEventPayloadMap[typeof item.eventType],
        );
      }

      for (const pos of plan.positionLatest.values()) {
        await handlePositionUpdated(tx, pos.payload);
      }

      for (const wallet of plan.walletLatest.values()) {
        await handleWalletUpdate(tx, wallet.payload);
      }
    },
    { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS },
  );

  return collectCommittedAckIds(plan);
}

async function runSingleEntryTx(
  db: DbTxRunner,
  entry: ParsedBatchEntry,
): Promise<void> {
  await db.$transaction(
    async (tx: Prisma.TransactionClient) => {
      await processEvent(
        tx,
        entry.eventType,
        entry.payload as Payloads.DbEventPayloadMap[typeof entry.eventType],
      );
    },
    { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS },
  );
}

// persists a stream batch transactionally and falls back to per-entry isolation if a poison pill fails the batch
export async function processStreamBatch(
  db: DbTxRunner,
  entries: ReadonlyArray<StreamMessageEntry>,
  retryCounts: Map<string, number> = new Map(),
): Promise<BatchProcessResult> {
  const plan = coalesceStreamBatch(entries);
  if (plan.validEntries.length === 0) {
    return { ackIds: [...plan.malformedIds], hadFailure: false };
  }

  try {
    const ackIds = await persistBatch(db, plan);
    for (const entry of plan.validEntries) {
      retryCounts.delete(entry.id);
    }
    return { ackIds, hadFailure: false };
  } catch (batchErr: unknown) {
    console.error("[db-worker] Batch transaction failed:", batchErr);

    // do not split batches or burn poison-pill retries when postgres itself is unavailable
    if (isTransientDbError(batchErr)) {
      return { ackIds: [...plan.malformedIds], hadFailure: true };
    }
  }

  const ackIds = [...plan.malformedIds];
  let hadFailure = false;

  for (const entry of plan.validEntries) {
    try {
      await runSingleEntryTx(db, entry);
      ackIds.push(entry.id);
      retryCounts.delete(entry.id);
    } catch (entryErr: unknown) {
      if (isTransientDbError(entryErr)) {
        hadFailure = true;
        break;
      }

      const attempts = (retryCounts.get(entry.id) ?? 0) + 1;
      if (attempts >= MAX_ENTRY_RETRIES) {
        console.error(
          `[db-worker] Isolating poison-pill entry ${entry.id} (${entry.eventType}) after ${attempts} attempts:`,
          entryErr,
        );
        ackIds.push(entry.id);
        retryCounts.delete(entry.id);
      } else {
        console.error(
          `[db-worker] Entry ${entry.id} (${entry.eventType}) failed (attempt ${attempts}/${MAX_ENTRY_RETRIES}):`,
          entryErr,
        );
        retryCounts.set(entry.id, attempts);
        hadFailure = true;
      }
    }
  }

  return { ackIds, hadFailure };
}
