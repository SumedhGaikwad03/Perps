import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { getAdminSecret, getJwtSecret } from "../config";
import { sendError } from "../http";

const EXPECTED_JWT_ERRORS = new Set([
  "JsonWebTokenError",
  "TokenExpiredError",
  "NotBeforeError",
]);

const verifiedJwtCache = new WeakMap<
  Request,
  { token: string; userId: string | null }
>();

// Per-request identity store keeps authenticated userId off global Express.Request types.
const requestUserIds = new WeakMap<Request, string>();

export function setAuthenticatedUserId(req: Request, userId: string): void {
  const trimmed = userId.trim();
  if (trimmed) {
    requestUserIds.set(req, trimmed);
  }
}

export function getAuthenticatedUserId(req: Request): string | null {
  return requestUserIds.get(req) ?? null;
}

function getStringHeader(req: Request, name: string): string {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
}

function verifyJwtToken(token: string, secret: string): JwtPayload | null {
  try {
    return jwt.verify(token, secret) as JwtPayload;
  } catch (err) {
    if (!(err instanceof Error) || !EXPECTED_JWT_ERRORS.has(err.name)) {
      console.warn("[Auth] Unexpected JWT verification error:", err);
    }
    return null;
  }
}

// hash both secrets to fixed 32-byte digests so timingSafeEqual never leaks length or throws
function constantTimeMatches(candidate: string, expected: string): boolean {
  const candidateDigest = createHash("sha256").update(candidate).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

// extracts userId from request JWT headers once per request (cached by request+token)
export function verifyJwtFromRequest(req: Request): string | null {
  // accept both custom token header and standard Bearer authorization
  const authHeader = getStringHeader(req, "authorization").trim();
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
  const token =
    getStringHeader(req, "token").trim() || (bearerMatch?.[1]?.trim() ?? "");

  if (!token) return null;

  const cached = verifiedJwtCache.get(req);
  if (cached && cached.token === token) {
    return cached.userId;
  }

  const decoded = verifyJwtToken(token, getJwtSecret());
  const userId =
    typeof decoded?.userId === "string" && decoded.userId.trim() !== ""
      ? decoded.userId
      : null;

  verifiedJwtCache.set(req, { token, userId });
  return userId;
}

export function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const userId = verifyJwtFromRequest(req);
  if (userId) {
    setAuthenticatedUserId(req, userId);
    return next();
  }

  return res.status(403).json({ message: "Incorrect token" });
}

export function adminMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const adminSecret =
    getStringHeader(req, "admin_secret") ||
    getStringHeader(req, "x-admin-token");

  if (adminSecret && constantTimeMatches(adminSecret, getAdminSecret())) {
    return next();
  }

  return res.status(403).json({ message: "Token is invalid" });
}

// extracts verified userId from protected routes without global Request mutation
export function requireUserId(req: Request, res: Response): string | null {
  const userId = getAuthenticatedUserId(req);
  if (userId) {
    return userId;
  }
  sendError(res, 401, "Unauthorized");
  return null;
}
