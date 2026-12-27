import type { Response } from "express";

export interface HttpTransportError {
  statusCode: number;
  message: string;
  retryAfterSec?: number;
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
  if (
    typeof err === "object" &&
    err !== null &&
    (("type" in err && (err as { type?: unknown }).type === "entity.too.large") ||
      ("status" in err && (err as { status?: unknown }).status === 413))
  ) {
    sendError(res, 413, "Request body too large");
    return true;
  }
  if (err instanceof SyntaxError && "body" in err) {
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
