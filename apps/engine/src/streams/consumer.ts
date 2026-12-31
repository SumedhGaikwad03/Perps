import { getErrorMessage, type toEngine } from "common";
// [DEMO - ISOLATED] Redundant optional demo cleanup handler
import { handlePurgeDemoUser } from "../demo/cleanup";
// [/DEMO]
import {
  ENGINE_GROUP,
  STREAM_KEY,
  STREAM_RETRY_BACKOFF_MS,
  WORKER_NAME,
} from "../config";
import {
  handleMarkPriceUpdate,
  syncAllMarkPricesToRedis,
} from "../market-data/mark-price.service";
import { handleOffRamp, handleOnRamp } from "../orders/collateral.service";
import { handleExitPosition } from "../orders/exit-position.service";
import { handleCreateMarket } from "../orders/market.service";
import { handleCancelOrder } from "../orders/order-cancellation";
import { handleCreateOrder } from "../orders/order.service";
import {
  handleFundingSample,
  handleSettleFunding,
} from "../risk/funding";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import { flushDirtyOpenOrders } from "../state/openOrders";
import { getAllOrderBooks } from "../state/orderbooks";
import { flushDirtyPositions } from "../state/positions";
import type { EngineStreamClient } from "../types";
import { withEngineLock } from "../utils/engineLock";
import { setEngineReplayMode } from "../utils/engineMode";
import { flushDirtyBalances } from "./publisher";
import { ackStreamEntry } from "./replies";

// this variable keeps track of the last processed entry id in the stream so we know where we left off broo
export let lastProcessedEntryId: string = "0-0";

let lastSnapshotBookmarkId: string = "0-0";
let isConsumerStopped = false;

export function stopEngineConsumer(): void {
  isConsumerStopped = true;
}

export function resetConsumerState(): void {
  lastProcessedEntryId = "0-0";
  lastSnapshotBookmarkId = "0-0";
}

function parseStreamTuple(id: string): [bigint, bigint] {
  const [msRaw = "0", seqRaw = "0"] = id.split("-");
  try {
    return [BigInt(msRaw), BigInt(seqRaw)];
  } catch {
    return [0n, 0n];
  }
}

// Numeric "<ms>-<seq>" comparison so Redis stream ordering never falls back to string sort ("99-0" > "100-0")
export function compareStreamIds(a: string, b: string): number {
  if (a === b) return 0;
  const [aMs, aSeq] = parseStreamTuple(a);
  const [bMs, bSeq] = parseStreamTuple(b);
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  if (aSeq === bSeq) return 0;
  return aSeq < bSeq ? -1 : 1;
}

// Sync RAM changes accumulated silently during replay out to Redis mirrors once catch-up finishes
export async function syncMirrorsAfterReplay(): Promise<void> {
  await flushDirtyBalances();
  flushDirtyPositions();
  flushDirtyOpenOrders();
  syncAllMarkPricesToRedis();
  for (const [marketId] of getAllOrderBooks()) {
    mirrorOrderBookDepth(marketId);
  }
}

// central command dispatcher shared by live stream consumption and crash-recovery replay
export async function executeEngineCommand(
  command: toEngine,
  loopbackId: string,
  entryId: string,
  clientRead: EngineStreamClient,
): Promise<void> {
  if (command.messageType === "CREATE_ORDER") {
    await handleCreateOrder(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "CREATE_MARKET") {
    await handleCreateMarket(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "ON_RAMP") {
    await handleOnRamp(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "OFF_RAMP") {
    await handleOffRamp(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "CANCEL_ORDER") {
    await handleCancelOrder(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "EXIT_POSITION") {
    await handleExitPosition(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType === "MARK_PRICE_UPDATE") {
    await handleMarkPriceUpdate(command, entryId, clientRead);
    return;
  }

  if (command.messageType === "FUNDING_SAMPLE") {
    await handleFundingSample(entryId, clientRead);
    return;
  }

  if (command.messageType === "SETTLE_FUNDING") {
    await handleSettleFunding(entryId, clientRead);
    return;
  }

  // [DEMO - ISOLATED] Redundant optional demo account purge command
  if (command.messageType === "PURGE_DEMO_USER") {
    await handlePurgeDemoUser(command, entryId, clientRead);
    return;
  }
  // [/DEMO]
}

export async function startEngineConsumer(
  clientRead: EngineStreamClient,
): Promise<void> {
  isConsumerStopped = false;
  // drain un-acked PEL messages ("0") first on boot/error so crashed commands finish before new ">" traffic
  let drainingPending = true;

  while (!isConsumerStopped) {
    try {
      const response = await clientRead.xReadGroup(
        ENGINE_GROUP,
        WORKER_NAME,
        [
          {
            key: STREAM_KEY,
            id: drainingPending ? "0" : ">",
          },
        ],
        drainingPending
          ? { COUNT: 20 }
          : {
              BLOCK: 2000,
              COUNT: 20,
            },
      );

      const messages = response?.[0]?.messages;
      if (!messages || messages.length === 0) {
        if (drainingPending) {
          drainingPending = false;
        }
        continue;
      }

      // execute the whole batch inside one engine lock so background pollers dont slice in mid-burst bro
      await withEngineLock(async () => {
        for (const entry of messages) {
          if (!entry) continue;

          if (
            lastSnapshotBookmarkId !== "0-0" &&
            compareStreamIds(entry.id, lastSnapshotBookmarkId) <= 0
          ) {
            await ackStreamEntry(clientRead, entry.id).catch(() => {});
            continue;
          }

          const loopbackId = entry.message.loopbackId ?? "";
          const payload = entry.message.payload;
          if (!payload) {
            await ackStreamEntry(clientRead, entry.id).catch(() => {});
            lastProcessedEntryId = entry.id;
            continue;
          }

          try {
            const command: toEngine = JSON.parse(payload);
            await executeEngineCommand(command, loopbackId, entry.id, clientRead);
            // advance bookmark only after the command finishes mutating RAM and flushing events
            lastProcessedEntryId = entry.id;
          } catch (entryErr) {
            console.error(`[Engine Entry Error] (${entry.id}):`, entryErr);
            // ack malformed payloads so one bad message doesnt poison-loop the whole queue bro
            await ackStreamEntry(clientRead, entry.id).catch(() => {});
            lastProcessedEntryId = entry.id;
          }
        }
      });
    } catch (err: unknown) {
      if (isConsumerStopped) break;
      drainingPending = true;
      console.error("[Engine Consumer Error]:", err);

      if (getErrorMessage(err).includes("NOGROUP")) {
        try {
          await clientRead.xGroupCreate(STREAM_KEY, ENGINE_GROUP, "0", {
            MKSTREAM: true,
          });
          console.log("Successfully recreated engine-consumer-group");
        } catch (groupErr: unknown) {
          if (!getErrorMessage(groupErr).includes("BUSYGROUP")) {
            console.error("Failed to re-create engine group:", groupErr);
          }
        }
      }

      await Bun.sleep(STREAM_RETRY_BACKOFF_MS);
    }
  }
}

export async function replayStreamCatchUp(
  clientRead: EngineStreamClient,
  fromStreamId: string,
): Promise<void> {
  if (!fromStreamId || fromStreamId === "0-0") return;

  lastSnapshotBookmarkId = fromStreamId;
  if (compareStreamIds(fromStreamId, lastProcessedEntryId) > 0) {
    lastProcessedEntryId = fromStreamId;
  }

  try {
    let lastDeliveredId = "0-0";
    let firstPendingId: string | null = null;

    if (clientRead.xInfoGroups) {
      try {
        const groups = await clientRead.xInfoGroups(STREAM_KEY);
        const engineGroup = groups.find((group) => group.name === ENGINE_GROUP);
        if (engineGroup?.["last-delivered-id"]) {
          lastDeliveredId = engineGroup["last-delivered-id"];
        }
      } catch (err) {
        console.warn("[Stream Replay] Failed to query XINFO GROUPS:", err);
      }
    }

    if (clientRead.xPending) {
      try {
        const pending = await clientRead.xPending(STREAM_KEY, ENGINE_GROUP);
        firstPendingId = pending.firstId;
      } catch (err) {
        console.warn("[Stream Replay] Failed to query XPENDING:", err);
      }
    }

    const missedEntries = await clientRead.xRange(
      STREAM_KEY,
      `(${fromStreamId}`,
      "+",
    );

    if (!missedEntries || missedEntries.length === 0) return;

    // Only replay the prefix already delivered & xAcked before crash; un-acked PEL entries and unread entries run normally in startEngineConsumer.
    const committedEntries =
      lastDeliveredId !== "0-0"
        ? missedEntries.filter((entry) => {
            if (!entry) return false;
            if (compareStreamIds(entry.id, lastDeliveredId) > 0) return false;
            if (firstPendingId && compareStreamIds(entry.id, firstPendingId) >= 0) {
              return false;
            }
            return true;
          })
        : [];

    if (committedEntries.length > 0) {
      console.log(
        `[Stream Replay] Catching up ${committedEntries.length} committed un-snapshotted entries`,
      );

      await withEngineLock(async () => {
        setEngineReplayMode(true);
        try {
          for (const entry of committedEntries) {
            if (!entry) continue;
            const payload = entry.message.payload;
            if (!payload) {
              lastProcessedEntryId = entry.id;
              continue;
            }
            try {
              const command: toEngine = JSON.parse(payload);
              // Replay already-committed entries in RAM only so db-events and WS broadcasts are never duplicated
              await executeEngineCommand(command, "", entry.id, clientRead);
              lastProcessedEntryId = entry.id;
            } catch (entryErr) {
              console.error(
                `[Stream Replay Entry Error] (${entry.id}):`,
                entryErr,
              );
              lastProcessedEntryId = entry.id;
            }
          }
        } finally {
          setEngineReplayMode(false);
        }

        await syncMirrorsAfterReplay();
      });
      console.log(
        "[Stream Replay] Catch up completed, state is fully updated",
      );
    }
  } catch (err) {
    console.error("[Stream Replay Error]:", err);
  }
}
