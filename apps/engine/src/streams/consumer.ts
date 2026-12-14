import type { toEngine } from "common";
import type { EngineStreamClient } from "../types";
import { STREAM_KEY, ENGINE_GROUP, WORKER_NAME } from "../config";
import {
  handleCreateOrder,
  handleCreateMarket,
  handleOnRamp,
  handleOffRamp,
  handleExitPosition,
  handleCancelOrder,
} from "../orders";
import { withEngineLock } from "../utils/engineLock";

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// this variable keeps track of the last processed entry id in the stream so we know where we left off broo
export let lastProcessedEntryId: string = "0-0";

// this function is the central dispatcher for executing commands in the engine 
// we made this seperate so both the live queue and the replay stream catchup can use it easily without repeating code broo
export async function executeEngineCommand(
  command: toEngine,
  loopbackId: string,
  entryId: string,
  clientRead: EngineStreamClient,
): Promise<void> {
  if (command.messageType == "CREATE_ORDER") {
    await handleCreateOrder(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType == "CREATE_MARKET") {
    await handleCreateMarket(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType == "ON_RAMP") {
    await handleOnRamp(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType == "OFF_RAMP") {
    await handleOffRamp(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType == "CANCEL_ORDER") {
    await handleCancelOrder(command, loopbackId, entryId, clientRead);
    return;
  }

  if (command.messageType == "EXIT_POSITION") {
    await handleExitPosition(command, loopbackId, entryId, clientRead);
    return;
  }
}

export async function startEngineConsumer(clientRead: EngineStreamClient): Promise<void> {
  while (true) {
    try {
      // this is the snippert that read the engine queue here
      const response = await clientRead.xReadGroup(
        ENGINE_GROUP, // this is the consumer group name
        WORKER_NAME, // this is the stream/worker we use to read data from
        //message is tagged in the ple with the WORKER_NAME
        [
          {
            key: "engine", // the redis stream key to consume  from
            id: ">", // this tell us that give only msg that are recent
          },
        ],
        {
          BLOCK: 0, // waits unitl a new query drops
          COUNT: 20, // drain bursts in one redis read instead of 1 msg per rtt 
        },
      );

      const messages = response?.[0]?.messages;
      if (!messages || messages.length === 0) {
        continue;
      }

      // execute the whole batch inside one engine lock so background pollers dont slice in mid-burst bro
      await withEngineLock(async () => {
        for (const entry of messages) {
          if (!entry) continue;

          const loopbackId = entry.message.loopbackId ?? "";
          const payload = entry.message.payload;
          if (!payload) {
            await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, entry.id).catch(() => {});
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
            await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, entry.id).catch(() => {});
            lastProcessedEntryId = entry.id;
          }
        }
      });
    } catch (err: unknown) {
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
    }
  }
}

export async function replayStreamCatchUp(
  clientRead: EngineStreamClient,
  fromStreamId: string,
): Promise<void> {
  if (!fromStreamId || fromStreamId === "0-0") return;

  try {
    // this variable here tells us that the missing entries
    // from the point of last stream id recoreded
    const missedEntries = await clientRead.xRange("engine", `(${fromStreamId}`, "+");

    if (missedEntries && missedEntries.length > 0) {
      console.log(`[Stream Replay] Catching up ${missedEntries.length} un-snapshotted entries`);

      await withEngineLock(async () => {
        for (const entry of missedEntries) {
          if (!entry) continue;
          const loopbackId = entry.message.loopbackId ?? "";
          const payload = entry.message.payload;
          if (!payload) {
            lastProcessedEntryId = entry.id;
            continue;
          }
          try {
            const command: toEngine = JSON.parse(payload);
            await executeEngineCommand(command, loopbackId, entry.id, clientRead);
            lastProcessedEntryId = entry.id;
          } catch (entryErr) {
            console.error(`[Stream Replay Entry Error] (${entry.id}):`, entryErr);
            lastProcessedEntryId = entry.id;
          }
        }
      });
      console.log(`[Stream Replay] Catch up completed, state is fully updated`);
    }
  } catch (err) {
    console.error("[Stream Replay Error]:", err);
  }
}


