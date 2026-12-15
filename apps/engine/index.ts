import { disconnectDb, requireDb } from "db";
import { createClient } from "redis";
import { bootstrapEngine } from "./src/bootstrap/hydrate";
import { ENGINE_GROUP, SNAPSHOT_INTERVAL_MS, STREAM_KEY } from "./src/config";
import {
  startBinanceWebSocket,
  stopBinanceWebSocket,
} from "./src/market-data/binance";
import {
  startFundingRatePoller,
  stopFundingRatePoller,
} from "./src/risk/funding";
import { ensureInsuranceFundAccount } from "./src/risk/insurance";
import {
  startLiquidationPoller,
  stopLiquidationPoller,
} from "./src/risk/liquidation";
import { clearPendingDepthTimers } from "./src/state/depthPublisher";
import { loadEngineSnapshot, takeEngineSnapShot } from "./src/state/snapShot";
import {
  lastProcessedEntryId,
  replayStreamCatchUp,
  startEngineConsumer,
  stopEngineConsumer,
} from "./src/streams/consumer";
import { publisher } from "./src/streams/publisher";
import { withEngineLock } from "./src/utils/engineLock";

// two dedicated redis clients: one blocking stream reader and one non-blocking publisher
const clientRead = createClient({ url: process.env.REDIS_URL });
clientRead.on("error", (err) => {
  console.error("[Engine Redis Read Error]:", err);
});

// fail fast if DATABASE_URL is missing before opening Redis streams
requireDb();

await Promise.all([clientRead.connect(), publisher.connect()]);

try {
  // create consumer group if not already created
  await clientRead.xGroupCreate(STREAM_KEY, ENGINE_GROUP, "0", {
    MKSTREAM: true,
  });
} catch (error: unknown) {
  if (!(error instanceof Error) || !error.message.includes("BUSYGROUP")) {
    throw error;
  }
}

// hybrid state recovery: redis snapshot + stream replay catchup, falling back to postgres hydration
const lastSnapshotStreamId = await loadEngineSnapshot(clientRead);

if (!lastSnapshotStreamId) {
  console.log(
    "[Engine snapshot was not found bro ] , trying back with the postgress fallback mech",
  );
  await bootstrapEngine();
} else {
  await replayStreamCatchUp(clientRead, lastSnapshotStreamId);
}

// make sure our own exchange insurance fund account exists in db, ram, and redis before trades arrive
await ensureInsuranceFundAccount();

console.log("Engine state ready.");
console.log("starting background daemons :");

startFundingRatePoller();
startLiquidationPoller();
startBinanceWebSocket();
console.log("all the backgrouund daemons are now working here ");

let isSnapshotting = false;
const snapshotInterval = setInterval(async () => {
  if (isSnapshotting || lastProcessedEntryId === "0-0") return;
  isSnapshotting = true;
  try {
    // Acquire engine lock so periodic snapshots never serialize RAM mid-command.
    await withEngineLock(async () => {
      if (lastProcessedEntryId !== "0-0") {
        await takeEngineSnapShot(clientRead, lastProcessedEntryId);
      }
    });
  } catch (err) {
    console.error("[Snapshot Interval Error]:", err);
  } finally {
    isSnapshotting = false;
  }
}, SNAPSHOT_INTERVAL_MS);

let isShuttingDown = false;
const handleShutDown = async () => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(
    "\n [Engine Shutdown] Signal received, stopping pollers and waiting for in-flight lock before snapshot...",
  );

  clearInterval(snapshotInterval);
  stopFundingRatePoller();
  stopLiquidationPoller();
  stopBinanceWebSocket();
  stopEngineConsumer();
  clearPendingDepthTimers();

  try {
    await withEngineLock(async () => {
      if (lastProcessedEntryId !== "0-0") {
        await takeEngineSnapShot(clientRead, lastProcessedEntryId);
      }
    });
  } catch (err) {
    console.error("[Engine Shutdown Snapshot Error]:", err);
  }

  // Quit blocking reader with a fallback disconnect so shutdown never hangs on an active BLOCK read.
  await Promise.allSettled([
    publisher.isOpen ? publisher.quit().catch(() => publisher.disconnect()) : Promise.resolve(),
    clientRead.isOpen
      ? Promise.race([clientRead.quit(), Bun.sleep(2500)]).catch(() =>
          clientRead.disconnect(),
        )
      : Promise.resolve(),
    disconnectDb(),
  ]);

  if (clientRead.isOpen) {
    clientRead.disconnect();
  }

  process.exit(0);
};

// clean shutdown on Ctrl+C or process termination signal
process.on("SIGINT", handleShutDown);
process.on("SIGTERM", handleShutDown);

console.log("ALl background daemons working . Listenting for orders...");

await startEngineConsumer(clientRead);
