import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import { requireDb } from "db";
import {
  JSON_BODY_LIMIT,
  getAdminSecret,
  getCorsOrigins,
  getJwtSecret,
  getPort,
} from "./src/config";
import { globalApiRateLimit } from "./src/middleware/rateLimit";
import {
  LoopbackOverloadError,
  closeLoopback,
  drainLoopback,
  initLoopback,
} from "./src/services/loopback";
import { closeRedis, connectRedis } from "./src/services/redis";
// [DEMO - ISOLATED] Optional 1-click demo route & cleanup worker imports
import { demoRouter } from "./src/demo/routes";
import {
  startDemoCleanupWorker,
  stopDemoCleanupWorker,
} from "./src/demo/service";
// [/DEMO]
import { authRouter } from "./src/routes/auth";
import { collateralRouter } from "./src/routes/collateral";
import { healthRouter } from "./src/routes/health";
import { marketRouter } from "./src/routes/markets";
import { orderRouter } from "./src/routes/orders";
import { userRouter } from "./src/routes/user";
import { sendError } from "./src/validation";

const app = express();
// Trust X-Forwarded-For only from local reverse proxy (Caddy on 127.0.0.1 / ::1)
app.set("trust proxy", "loopback");
const corsOrigins = getCorsOrigins();

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (corsOrigins.length > 0) {
        return callback(null, corsOrigins.includes(origin));
      }
      if (process.env.NODE_ENV === "production") {
        return callback(null, false);
      }
      // allow localhost dev clients in non-prod when CORS_ORIGIN is unset instead of reflecting any origin
      const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(
        origin,
      );
      return callback(null, isLocalDev);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "token",
      "x-admin-token",
      "admin_secret",
    ],
    exposedHeaders: [
      "Retry-After",
      "RateLimit-Limit",
      "RateLimit-Remaining",
      "RateLimit-Reset",
    ],
  }),
);

app.use(express.json({ limit: JSON_BODY_LIMIT }));

app.use(healthRouter);
app.use("/api/v1", globalApiRateLimit);
app.use("/api/v1", healthRouter);
app.use("/api/v1", authRouter);
// [DEMO - ISOLATED] Mounts POST /api/v1/demo-login separately from core authRouter
app.use("/api/v1", demoRouter);
// [/DEMO]
app.use("/api/v1", orderRouter);
app.use("/api/v1", marketRouter);
app.use("/api/v1", collateralRouter);
app.use("/api/v1/user", userRouter);

// global express 5 error handler: log full error server-side without leaking stack/db details
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (
    typeof err === "object" &&
    err !== null &&
    (("type" in err && (err as { type?: unknown }).type === "entity.too.large") ||
      ("status" in err && (err as { status?: unknown }).status === 413))
  ) {
    return sendError(res, 413, "Request body too large");
  }
  if (err instanceof LoopbackOverloadError) {
    res.setHeader("Retry-After", "1");
    return sendError(res, 503, err.message);
  }
  if (err instanceof SyntaxError && "body" in err) {
    return sendError(res, 400, "Invalid JSON body");
  }
  console.error("[Backend Error]", err);
  if (res.headersSent) return;
  return sendError(res, 500, "Internal Server Error");
});

async function startServer(): Promise<void> {
  // verify required config/secrets/db and wait for redis/pub-sub before accepting HTTP traffic
  const port = getPort();
  getJwtSecret();
  getAdminSecret();
  requireDb();
  await Promise.all([connectRedis(), initLoopback()]);
  // [DEMO - ISOLATED] Periodic cleanup worker for expired demo accounts
  startDemoCleanupWorker();
  // [/DEMO]

  const server = await new Promise<ReturnType<typeof app.listen>>(
    (resolve, reject) => {
      const httpServer = app.listen(port, "0.0.0.0", () => {
        console.log(`Backend server listening on http://0.0.0.0:${port}`);
        resolve(httpServer);
      });
      httpServer.once("error", reject);
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Backend] Received ${signal}, shutting down...`);
    // [DEMO - ISOLATED] Stop demo cleanup interval on shutdown
    stopDemoCleanupWorker();
    // [/DEMO]

    // stop accepting new requests, let active loopback promises settle, then close redis
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (
        server as { closeIdleConnections?: () => void }
      ).closeIdleConnections?.();
    });

    await drainLoopback();
    await Promise.all([closeLoopback(), closeRedis()]);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startServer().catch((err) => {
  console.error("[Backend] Fatal startup error:", err);
  process.exit(1);
});
