import { redisPubChannels, type EngineResponsePayload } from "common";
import { ENGINE_GROUP, STREAM_KEY } from "../config";
import type { EngineAckClient } from "../types";
import { isEngineReplayMode } from "../utils/engineMode";
import { publisher } from "./publisher";

// route engine reply back to the exact backend instance via pub/sub (skips internal/replay actions with empty loopbackId)
export async function replyToBackend(
  loopbackId: string,
  status: "SUCCESS" | "REJECTED",
  data: unknown = "",
  error = "",
): Promise<void> {
  if (isEngineReplayMode() || !loopbackId || !publisher.isOpen) return;
  const sepIdx = loopbackId.indexOf(":");
  const instanceId = sepIdx > 0 ? loopbackId.slice(0, sepIdx) : "";
  if (!instanceId) return;

  const payload: EngineResponsePayload = { loopbackId, status, data, error };
  await publisher.publish(
    redisPubChannels.backend(instanceId),
    JSON.stringify(payload),
  );
}

// Central xAck helper so committed replay entries never double-ack in Redis
export async function ackStreamEntry(
  clientRead: EngineAckClient,
  streamEntryId: string,
): Promise<void> {
  if (isEngineReplayMode() || !streamEntryId) return;
  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
}

// Publishes execution reply to `pub:backend:<instanceId>` and acknowledges the consumed engine stream entry together.
export async function replyAndAck(
  clientRead: EngineAckClient,
  streamEntryId: string,
  loopbackId: string,
  status: "SUCCESS" | "REJECTED",
  data: unknown = "",
  error = "",
): Promise<void> {
  await replyToBackend(loopbackId, status, data, error);
  await ackStreamEntry(clientRead, streamEntryId);
}

// Rejects an invalid engine command and acknowledges the stream entry so it never loops.
export async function rejectAndAck(
  clientRead: EngineAckClient,
  streamEntryId: string,
  loopbackId: string,
  error: string,
  data: unknown = "",
): Promise<void> {
  await replyAndAck(clientRead, streamEntryId, loopbackId, "REJECTED", data, error);
}
