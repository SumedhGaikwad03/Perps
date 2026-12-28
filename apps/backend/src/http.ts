import type { toEngine } from "common/engine";
import type { Response } from "express";
import {
  type EngineLoopbackReply,
  type EngineLoopbackSuccess,
  isLoopbackRejected,
  loopback,
} from "./services/loopback";

/**
 * Structural duck-typed contract so transport/RPC errors map cleanly to HTTP status codes.
 */
export interface HttpTransportError {
  statusCode: number;
  message: string;
  retryAfterSec?: number;
}

export function isPayloadTooLargeError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const candidate = err as { type?: unknown; status?: unknown };
  return candidate.type === "entity.too.large" || candidate.status === 413;
}

export function isInvalidJsonSyntaxError(err: unknown): boolean {
  return err instanceof SyntaxError && "body" in err;
}

export function isHttpTransportError(
  err: unknown,
): err is HttpTransportError & Error {
  return (
    err instanceof Error &&
    "statusCode" in err &&
    typeof (err as { statusCode?: unknown }).statusCode === "number"
  );
}

export function sendError(res: Response, status: number, message: string) {
  return res.status(status).json({ message });
}

// Handles known transport errors (body limit, JSON parse, overload/timeout) without hiding bugs 

export function trySendKnownHttpError(res: Response, err: unknown): boolean {
  if (res.headersSent) return true;

  if (isPayloadTooLargeError(err)) {
    sendError(res, 413, "Request body too large");
    return true;
  }

  if (isInvalidJsonSyntaxError(err)) {
    sendError(res, 400, "Invalid JSON body");
    return true;
  }

  if (isHttpTransportError(err)) { 
    if (err.retryAfterSec !== undefined) {
      res.setHeader("Retry-After", String(err.retryAfterSec));
    }
    sendError(res, err.statusCode, err.message);
    return true;
  }
  return false;

} 

export function sendUnexpectedError(res: Response, err: unknown): void {
  if (trySendKnownHttpError(res, err)) return;
  console.error("[Backend Error]", err);
  if (res.headersSent) return;
  sendError(res, 500, "Internal Server Error");
}

// Dispatches an engine command and maps known transport/rejection errors cleanly to HTTP responses.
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
    if (trySendKnownHttpError(res, err)) {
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
