import { randomUUIDv7 } from "bun";
import type { EngineResponsePayload, toEngine } from "common/engine";
import { redisPubChannels } from "common/redis";
import type { Response } from "express";
import { createClient } from "redis";
import {
  ENGINE_STREAM_KEY,
  LOOPBACK_TIMEOUT_MS,
  MAX_PENDING_LOOPBACK,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
  getRedisUrl,
} from "../config";
import { sendError, trySendKnownHttpError } from "../http";
import { closeRedisClient } from "./redis";

export type EngineLoopbackSuccess = Record<string, unknown> | string | null;

export interface EngineLoopbackRejected {
  status: "REJECTED";
  error: string;
}

export type EngineLoopbackReply = EngineLoopbackSuccess | EngineLoopbackRejected;

export class LoopbackOverloadError extends Error {
  readonly statusCode = 503;
  readonly retryAfterSec = 1;

  constructor(
    message = "Exchange engine is busy. Please retry shortly.",
  ) {
    super(message);
    this.name = "LoopbackOverloadError";
  }
}

export class LoopbackTimeoutError extends Error {
  readonly statusCode = 504;
  readonly loopbackId: string;

  constructor(loopbackId: string, timeoutMs: number) {
    super(`Engine loopback timed out after ${timeoutMs}ms for id ${loopbackId}`);
    this.name = "LoopbackTimeoutError";
    this.loopbackId = loopbackId;
  }
}

export class LoopbackProtocolError extends Error {
  readonly loopbackId: string;

  constructor(loopbackId: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LoopbackProtocolError";
    this.loopbackId = loopbackId;
  }
}

// unique id per backend process so engine pub/sub replies always return to the caller holding the promise
const INSTANCE_ID = randomUUIDv7();
const BACKEND_REPLY_CHANNEL = redisPubChannels.backend(INSTANCE_ID);

export const loopbackClient = createClient({ url: getRedisUrl() });
const subscriber = createClient({ url: getRedisUrl() });

// attach error listeners on both clients so redis blips log instead of crashing the process
loopbackClient.on("error", (err) => {
  console.error("[Backend Loopback] Publisher client error:", err);
});
subscriber.on("error", (err) => {
  console.error("[Backend Loopback] Subscriber client error:", err);
});

interface DeferredPromise {
  resolve: (value: EngineLoopbackReply) => void;
  reject: (reason: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

const loopBackResolves = new Map<string, DeferredPromise>();
const drainWaiters: Array<() => void> = [];
let isInitialized = false;
let isShuttingDown = false;

export function getInstanceId(): string {
  return INSTANCE_ID;
}

export function getPendingLoopbackCount(): number {
  return loopBackResolves.size;
}

export function resetLoopbackShutdownState(): void {
  isShuttingDown = false;
}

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

function normalizeLoopbackData(data: unknown): EngineLoopbackSuccess {
  if (data === undefined || data === null || data === "") return null;
  if (typeof data === "string") {
    try {
      return JSON.parse(data) as Record<string, unknown>;
    } catch {
      return data;
    }
  }
  if (typeof data === "object") {
    return data as Record<string, unknown>;
  }
  return String(data);
}

// removes a pending promise, clears its timeout, and wakes shutdown drainers once empty
function takePending(loopbackId: string): DeferredPromise | undefined {
  const pending = loopBackResolves.get(loopbackId);
  if (!pending) return undefined;

  clearTimeout(pending.timer);
  loopBackResolves.delete(loopbackId);

  if (loopBackResolves.size === 0 && drainWaiters.length > 0) {
    while (drainWaiters.length > 0) {
      drainWaiters.shift()?.();
    }
  }
  return pending;
}

// handles pub/sub replies from the engine; exported so tests can exercise correlation directly
export function handleLoopbackMessage(rawMessage: string): void {
  let parsed: EngineResponsePayload;
  try {
    parsed = JSON.parse(rawMessage) as EngineResponsePayload;
  } catch (err) {
    console.warn("[Backend Loopback] Failed to parse engine reply JSON:", err);
    return;
  }

  if (!parsed || typeof parsed.loopbackId !== "string") return;

  const pending = takePending(parsed.loopbackId);
  if (!pending) return;

  if (parsed.status === "SUCCESS") {
    pending.resolve(normalizeLoopbackData(parsed.data));
  } else if (parsed.status === "REJECTED") {
    pending.resolve({
      status: "REJECTED",
      error: parsed.error || "ENGINE_REJECTED_ORDER",
    });
  } else {
    pending.reject(
      new LoopbackProtocolError(
        parsed.loopbackId,
        parsed.error || "Engine rejected request",
        { cause: parsed },
      ),
    );
  }
}

export async function initLoopback(): Promise<void> {
  isShuttingDown = false;
  if (isInitialized) return;

  await Promise.all([
    loopbackClient.isOpen ? Promise.resolve() : loopbackClient.connect(),
    subscriber.isOpen ? Promise.resolve() : subscriber.connect(),
  ]);

  await subscriber.subscribe(BACKEND_REPLY_CHANNEL, (message) => {
    handleLoopbackMessage(message);
  });

  isInitialized = true;
}

// sends a command to the durable engine stream and awaits its pub/sub reply for this instance
export function loopback(
  message: toEngine,
  timeoutMs = LOOPBACK_TIMEOUT_MS,
  maxPending = MAX_PENDING_LOOPBACK,
): Promise<EngineLoopbackReply> {
  if (isShuttingDown) {
    return Promise.reject(new Error("Backend is shutting down"));
  }
  if (loopBackResolves.size >= maxPending) {
    return Promise.reject(new LoopbackOverloadError());
  }

  return new Promise((resolve, reject) => {
    const loopbackId = `${INSTANCE_ID}:${randomUUIDv7()}`;

    if (process.env.DEBUG_LOOPBACK) {
      console.log(`loopback id generated: ${loopbackId}`);
    }

    // arm the timeout before xAdd so stalled redis writes cant hang requests forever
    const timer = setTimeout(() => {
      const timedOut = takePending(loopbackId);
      timedOut?.reject(new LoopbackTimeoutError(loopbackId, timeoutMs));
    }, timeoutMs);

    loopBackResolves.set(loopbackId, { resolve, reject, timer });

    loopbackClient
      .xAdd(ENGINE_STREAM_KEY, "*", {
        loopbackId,
        payload: JSON.stringify(message),
      })
      .catch((error) => {
        const failed = takePending(loopbackId);
        failed?.reject(error);
      });
  });
}

// lets in-flight loopback requests finish settling before closing redis during shutdown
export function drainLoopback(
  timeoutMs = SHUTDOWN_DRAIN_TIMEOUT_MS,
): Promise<void> {
  isShuttingDown = true;
  if (loopBackResolves.size === 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      resolve();
    };

    const guardTimer = setTimeout(finish, timeoutMs);
    drainWaiters.push(finish);
  });
}

export async function closeLoopback(): Promise<void> {
  isInitialized = false;
  await Promise.all([
    closeRedisClient(subscriber),
    closeRedisClient(loopbackClient),
  ]);
}

// Dispatches an engine command and handles overload/timeout/rejection mapping without hiding unexpected errors.
export async function dispatchLoopback(
  res: Response,
  command: toEngine,
  options?: {
    defaultRejectionMessage?: string;
    mapRejectionStatus?: (error: string) => number;
    includeResultOnReject?: boolean;
    onFailure?: () => Promise<void> | void;
  },
): Promise<{ ok: true; data: EngineLoopbackSuccess } | { ok: false }> {
  let reply: EngineLoopbackReply;
  try {
    reply = await loopback(command);
  } catch (err) {
    await options?.onFailure?.();
    if (err instanceof LoopbackOverloadError || err instanceof LoopbackTimeoutError) {
      trySendKnownHttpError(res, err);
      return { ok: false };
    }
    throw err;
  }
  if (isLoopbackRejected(reply)) {
    await options?.onFailure?.();
    const message =
      reply.error ||
      options?.defaultRejectionMessage ||
      "Request rejected by engine";
    const status = options?.mapRejectionStatus
      ? options.mapRejectionStatus(reply.error)
      : 400;

    if (options?.includeResultOnReject) {
      res.status(status).json({ message, result: reply });
    } else {
      sendError(res, status, message);
    }
    return { ok: false };
  }
  return { ok: true, data: reply };
}
