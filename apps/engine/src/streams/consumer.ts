import type { toEngine } from "common";
import { STREAM_KEY, ENGINE_GROUP, WORKER_NAME } from "../config";
import {
  handleCreateOrder,
  handleCreateMarket,
  handleOnRamp,
  handleOffRamp,
  handleExitPosition,
  handleCancelOrder,
  handleBatchQuotes,
} from "../orders";
import { withEngineLock } from "../utils/engineLock";

// this variable keeps track of the last processed entry id in the stream so we know where we left off broo
export let lastProcessedEntryId: string = "0-0";

// this function is the central dispatcher for executing commands in the engine 
// we made this seperate so both the live queue and the replay stream catchup can use it easily without repeating code broo
export async function executeEngineCommand(
  command: toEngine,
  loopbackId: string,
  entryId: string,
  clientRead: any,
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

  if (command.messageType == "BATCH_QUOTES") {
    await handleBatchQuotes(command, loopbackId, entryId, clientRead);
    return;
  }
}

export async function startEngineConsumer(clientRead: any): Promise<void> {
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
          COUNT: 20, // drain bursts in one redis read instead of 1 msg per rtt bro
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

          // updating the last processed id so that our snapshot always knows the exact bookmark in the stream broo
          lastProcessedEntryId = entry.id;
          const loopbackId = entry.message.loopbackId;

          try {
            const command: toEngine = JSON.parse(entry.message.payload!);
            await executeEngineCommand(command, loopbackId, entry.id, clientRead);
          } catch (entryErr) {
            console.error(`[Engine Entry Error] (${entry.id}):`, entryErr);
            // ack malformed payloads so one bad message doesnt poison-loop the whole queue bro
            await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, entry.id).catch(() => {});
          }
        }
      });
    } catch (err: any) {
      console.error("[Engine Consumer Error]:", err);
      if (err?.message?.includes("NOGROUP")) {
        try {
          await clientRead.xGroupCreate(STREAM_KEY, ENGINE_GROUP, "0", {
            MKSTREAM: true,
          });
          console.log("Successfully recreated engine-consumer-group");
        } catch (groupErr: any) {
          if (!groupErr?.message?.includes("BUSYGROUP")) {
            console.error("Failed to re-create engine group:", groupErr);
          }
        }
      }
    }
  }
}

export async function replayStreamCatchUp(
  clientRead: any,
  fromStreamId: string,
): Promise<void> {
  if (!fromStreamId || fromStreamId === "0-0") return;

  try {
    // this variable here tells us that the missing entries
    // from the point of last stream id recoreded
    const missedEntries = await clientRead.xRange("engine", `(${fromStreamId}`, "+");

    if (missedEntries && missedEntries.length > 0) {
      console.log(`[Stream Replay] Catching up ${missedEntries.length} these are the un supported entries`);

      for (const entry of missedEntries) {
        lastProcessedEntryId = entry.id;

        const loopbackId = entry.message.loopbackId;
        const command: toEngine = JSON.parse(entry.message.payload!);
        // the command variable holds the entire object with all its fields 
        await executeEngineCommand(command, loopbackId, entry.id, clientRead);
      }
      console.log(`[Stream Replay ] Catch up is now completed , state is fully updated `);
    }
  } catch (err) {
    console.error("[Stream Replay Error]:", err);
  }
}


