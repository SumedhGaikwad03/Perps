import { resolve } from "bun";
import type { toEngine } from "common";
import { createClient } from "redis";
import { randomUUIDv7 } from "bun";

// We are creating a redis client in this file as this is the only way to use redis streams
const client = createClient();
const subscriber = createClient();

// This is the consumer group that consumes/listens request from the backend
const BACKEND_CONSUMER_GROUP = "backend-consumer-group";
const WORKER_NAME = "backend-instance-one";

export type EngineLoopbackSuccess = Record<string, unknown> | string | null;

export interface EngineLoopbackRejected {
  status: "REJECTED";
  error: string;
}

export type EngineLoopbackReply = EngineLoopbackSuccess | EngineLoopbackRejected;

export function isLoopbackRejected(
  reply: EngineLoopbackReply,
): reply is EngineLoopbackRejected {
  return (
    typeof reply === "object" &&
    reply !== null &&
    "status" in reply &&
    reply.status === "REJECTED"
  );
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseLoopbackData(raw?: string): EngineLoopbackSuccess {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw;
  }
}

// This is the object we store in the loopback resolves id that will have an identifier and the object that will be of this shape
// to resolve or reject the promise
interface DefferedPromise {
  resolve: (value: EngineLoopbackReply) => void;
  reject: (reason: unknown) => void;
  timer?: ReturnType<typeof setTimeout>; // We store timeout id here
}

async function initializeRedis() {
  await Promise.all([client.connect(), subscriber.connect()]);

  try {
    // Here we are creating a stream to-backend and with the name of consumer group and 0 says to
    // process from the beginning / new messages
    await client.xGroupCreate("to-backend", BACKEND_CONSUMER_GROUP, "0", {
      MKSTREAM: true,
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("BUSYGROUP")) {
      throw error;
    }
  }
}

// This map stores all the loopbackIds that are basically all the operations that
// we have sent forward to the engine. This map helps us to track, reject and resolve those operations here.
const loopBackResolves = new Map<string, DefferedPromise>();

// This loopback function accepts messages typed as toEngine
export function loopback(message: toEngine): Promise<EngineLoopbackReply> {
  return new Promise((resolve, reject) => {
    // Generates a random cryptographically secure uuid for each redis request cycle
    const loopbackId = randomUUIDv7();

    if (process.env.DEBUG_LOOPBACK) {
      console.log(`loopback id is genreated by the file ${loopbackId}`);
    }

    // We store three things in this object: resolve, reject, and timer id
    const pendingPromise: DefferedPromise = {
      resolve,
      reject,
    };

    // Store the loopback id and the promise object in the map so we can later resolve it or reject it
    loopBackResolves.set(loopbackId, pendingPromise);

    // Add the request to the queue called "engine" with the loopbackId and stringified message
    client
      .xAdd("engine", "*", { loopbackId, payload: JSON.stringify(message) })
      .then(() => {
        pendingPromise.timer = setTimeout(() => {
          // This block executes when 10 seconds have elapsed and rejects the promise
          const currentPendingPromise = loopBackResolves.get(loopbackId);

          if (currentPendingPromise) {
            if (currentPendingPromise.timer) {
              clearTimeout(currentPendingPromise.timer);
            }

            loopBackResolves.delete(loopbackId);

            currentPendingPromise.reject(
              new Error(
                `Engine loopback timed out after 10000 for id ${loopbackId}`,
              ),
            );
          }
        }, 10000);
      })
      .catch((error) => {
        // If the request fails to publish, delete that id from loopback resolves and reject
        loopBackResolves.delete(loopbackId);
        reject(error);
      });
  });
}

// Now the loopback also needs to listen to the messages from the engine
async function main() {
  while (1) {
    // pull up to 20 engine replies at once so bot bursts dont wait 1-by-1 on redis rtts bro
    const currentMsg = await subscriber.xReadGroup(
      BACKEND_CONSUMER_GROUP,
      WORKER_NAME,
      [
        {
          key: "to-backend",
          id: ">",
        },
      ],
      {
        BLOCK: 0,
        COUNT: 20,
      },
    );

    try {
      const entries = currentMsg?.[0]?.messages;
      if (!entries || entries.length === 0) {
        continue;
      }

      const ackIds: string[] = [];

      for (const entry of entries) {
        if (!entry) continue;

        const { loopbackId, status, data, error } = entry.message as {
          loopbackId: string;
          status: "SUCCESS" | "REJECTED" | "ERROR";
          data?: string;
          error?: string;
        };

        // resolve or reject the waiting http request and clear its 10s timer so timers dont leak bro
        const pendingPromise = loopBackResolves.get(loopbackId);
        if (pendingPromise) {
          if (pendingPromise.timer) {
            clearTimeout(pendingPromise.timer);
          }
          loopBackResolves.delete(loopbackId);
        }

        if (status === "SUCCESS") {
          pendingPromise?.resolve(parseLoopbackData(data));
        } else if (status === "REJECTED") {
          pendingPromise?.resolve({
            status: "REJECTED",
            error: error || "ENGINE_REJECTED_ORDER",
          });
        } else {
          pendingPromise?.reject(new Error(error || "engine rejected request "));
        }

        ackIds.push(entry.id);
      }

      // acknowledge the whole batch in one redis xAck call bro
      if (ackIds.length > 0) {
        await subscriber.xAck("to-backend", BACKEND_CONSUMER_GROUP, ackIds);
      }
    } catch (error: unknown) {
      console.log("consumer erroe in backend ", error);
      if (getErrorMessage(error).includes("NOGROUP")) {
        try {
          await client.xGroupCreate("to-backend", BACKEND_CONSUMER_GROUP, "0", {
            MKSTREAM: true,
          });
          console.log("Successfully recreated backend-consumer-group");
        } catch (groupErr: unknown) {
          if (!getErrorMessage(groupErr).includes("BUSYGROUP")) {
            console.error("Failed to re-create backend group:", groupErr);
          }
        }
      }
    }
  }
}

initializeRedis()
  .then(() => main())
  .catch(console.error);
