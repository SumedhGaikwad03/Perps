import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import {
  PORT,
  getAdminSecret,
  getCorsOrigins,
  getJwtSecret,
} from "./src/config";
import { closeLoopback, drainLoopback, initLoopback } from "./src/loopback";
import { closeRedis, connectRedis } from "./src/redis";
import { authRouter } from "./src/routes/auth.routes";
import { collateralRouter } from "./src/routes/collateral.routes";
import { marketRouter } from "./src/routes/market.routes";
import { orderRouter } from "./src/routes/order.routes";
import { userRouter } from "./src/routes/user.routes";
import { sendError } from "./src/validation";

const app = express();
const corsOrigins = getCorsOrigins();

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (corsOrigins.length > 0) {
        return callback(null, corsOrigins.includes(origin));
      }
      // allow localhost dev clients when CORS_ORIGIN is unset instead of reflecting any origin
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
  }),
);

app.use(express.json());

app.use("/api/v1", authRouter);
app.use("/api/v1", orderRouter);
app.use("/api/v1", marketRouter);
app.use("/api/v1", collateralRouter);
app.use("/api/v1/user", userRouter);

// global express 5 error handler: log full error server-side without leaking stack/db details
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    return sendError(res, 400, "Invalid JSON body");
  }
  console.error("[Backend Error]", err);
  if (res.headersSent) return;
  return sendError(res, 500, "Internal Server Error");
});

async function startServer(): Promise<void> {
  // verify required auth secrets and wait for redis/pub-sub before accepting HTTP traffic
  getJwtSecret();
  getAdminSecret();
  await Promise.all([connectRedis(), initLoopback()]);

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Backend server listening on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Backend] Received ${signal}, shutting down...`);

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
