import { getErrorMessage, type toEngine } from "common";
import {
  ENGINE_GROUP,
  STREAM_KEY,
  STREAM_RETRY_BACKOFF_MS,
  WORKER_NAME,
} from "../config";
import { handleOffRamp, handleOnRamp } from "../orders/collateral.service";
import { handleExitPosition } from "../orders/exit-position.service";
import { handleCreateMarket } from "../orders/market.service";
import { handleCancelOrder } from "../orders/order-cancellation";
import { handleCreateOrder } from "../orders/order.service";
import type { EngineStreamClient } from "../types";
import { withEngineLock } from "../utils/engineLock";

// this variable keeps track of the last processed entry id in the stream so we know where we left off broo
export let lastProcessedEntryId: string = "0-0";

let isConsumerStopped = false;

export function stopEngineConsumer(): void {
  isConsumerStopped = true;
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

          const loopbackId = entry.message.loopbackId ?? "";
          const payload = entry.message.payload;
          if (!payload) {
            await clientRead
              .xAck(STREAM_KEY, ENGINE_GROUP, entry.id)
              .catch(() => {});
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
            await clientRead
              .xAck(STREAM_KEY, ENGINE_GROUP, entry.id)
              .catch(() => {});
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

  try {
    const missedEntries = await clientRead.xRange(
      STREAM_KEY,
      `(${fromStreamId}`,
      "+",
    );

    if (missedEntries && missedEntries.length > 0) {
      console.log(
        `[Stream Replay] Catching up ${missedEntries.length} un-snapshotted entries`,
      );

      await withEngineLock(async () => {
        for (const entry of missedEntries) {
          if (!entry) continue;
          const payload = entry.message.payload;
          if (!payload) {
            lastProcessedEntryId = entry.id;
            continue;
          }
          try {
            const command: toEngine = JSON.parse(payload);
            // pass empty loopbackId on replay so crash recovery doesnt publish stale replies to old backend instances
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
      });
      console.log(
        "[Stream Replay] Catch up completed, state is fully updated",
      );
    }
  } catch (err) {
    console.error("[Stream Replay Error]:", err);
  }
}
