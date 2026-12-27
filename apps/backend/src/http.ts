import type { Response } from "express";

/**
 * Structural duck-typed contract so transport/RPC errors (e.g. from `services/loopback.ts`)
 * map to HTTP status codes without coupling `http.ts` to Redis or loopback clients.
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

// Handles known transport errors (body limit, JSON parse, overload/timeout) without hiding bugs.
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
