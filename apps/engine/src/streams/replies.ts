import { ENGINE_GROUP, STREAM_KEY } from "../config";
import type { EngineAckClient } from "../types";
import { publisher } from "./publisher";

// Sends an engine reply to `to-backend` when a loopbackId is present (skips internal risk actions).
export async function replyToBackend(
  loopbackId: string,
  status: "SUCCESS" | "REJECTED",
  data: unknown = "",
  error = "",
): Promise<void> {
  if (!loopbackId) return;
  await publisher.xAdd("to-backend", "*", {
    loopbackId,
    status,
    data: typeof data === "string" ? data : JSON.stringify(data),
    error,
  });
}

// Replies to `to-backend` and acknowledges the consumed engine stream entry together.
export async function replyAndAck(
  clientRead: EngineAckClient,
  streamEntryId: string,
  loopbackId: string,
  status: "SUCCESS" | "REJECTED",
  data: unknown = "",
  error = "",
): Promise<void> {
  await replyToBackend(loopbackId, status, data, error);
  await clientRead.xAck(STREAM_KEY, ENGINE_GROUP, streamEntryId);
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
