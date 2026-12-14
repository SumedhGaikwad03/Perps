import type { NextFunction, Request, Response } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";

function verifyJwtToken(token: string, secret: string): JwtPayload | null {
  try {
    return jwt.verify(token, secret) as JwtPayload;
  } catch (err) {
    // Expected failures when token is expired, signed for another secret, or malformed.
    if (
      err instanceof Error &&
      (err.name === "JsonWebTokenError" ||
        err.name === "TokenExpiredError" ||
        err.name === "NotBeforeError")
    ) {
      return null;
    }
    console.warn("[Auth] Unexpected JWT verification error:", err);
    return null;
  }
}

export function authmiddleware(req: Request, res: Response, next: NextFunction) {
  // accept both custom token header or standard bearer authorization bro
  const authHeader = req.headers.authorization;
  const token =
    (req.headers.token as string) ||
    (authHeader ? authHeader.replace(/^Bearer\s+/i, "") : "");

  const secret = process.env.JWT_SECRET;
  if (!secret || !token) {
    return res.status(403).json({ message: "Incorrect token" });
  }

  const decoded = verifyJwtToken(token, secret);
  if (decoded?.userId) {
    req.userId = decoded.userId;
    return next();
  }

  return res.status(403).json({ message: "Incorrect token" });
}

export function adminMiddleWare(req: Request, res: Response, next: NextFunction) {
  const adminSecret =
    (req.headers.admin_secret as string) ||
    (req.headers["x-admin-token"] as string) ||
    (req.headers.token as string);

  // Raw shared admin secret fast path
  if (adminSecret && process.env.ADMIN_SECRET && adminSecret === process.env.ADMIN_SECRET) {
    if (req.headers.token && process.env.JWT_SECRET) {
      const userDecoded = verifyJwtToken(
        req.headers.token as string,
        process.env.JWT_SECRET,
      );
      if (userDecoded?.userId) {
        req.userId = userDecoded.userId;
      }
    }
    return next();
  }

  // Signed admin JWT path
  if (adminSecret && process.env.ADMIN_SECRET) {
    const decoded = verifyJwtToken(adminSecret, process.env.ADMIN_SECRET);
    if (decoded?.userId) {
      req.userId = decoded.userId;
      return next();
    }
  }

  return res.status(403).json({ message: "Token is invaild bro " });
}