import { createClient } from "redis";
import { STREAM_KEY, ENGINE_GROUP } from "./src/config";
import { startBinanceWebSocket } from "./src/market-data";
import { startFundingRatePoller, startLiquidationPoller, ensureInsuranceFundAccount } from "./src/risk";
import { startEngineConsumer, publisher, replayStreamCatchUp, lastProcessedEntryId } from "./src/streams";
import { bootstrapEngine } from "./src/bootstrap/hydrate";
import { loadEngineSnapshot, takeEngineSnapShot } from "./src/state";
import { withEngineLock } from "./src/utils/engineLock";

export { SUPPORTED_BASE_TOKEN, type BaseToken } from "./src/types";

// we iniataire two instances that would read and publish the message for this stream
const clientRead = createClient({ url: process.env.REDIS_URL });
await Promise.all([clientRead.connect(), publisher.connect()]);

try {
  // we create am engine group if not already created
  await clientRead.xGroupCreate(STREAM_KEY, ENGINE_GROUP, "0", {
    MKSTREAM: true,
  });
} catch (error: unknown) {
  if (!(error instanceof Error) || !error.message.includes("BUSYGROUP")) {
    throw error;
  }
}


// this is the time to implemt hybrid snapshot one with the database 
// on with the snapshot mechnasim 

const lastSnapshotStreamId = await loadEngineSnapshot(clientRead);

if(!lastSnapshotStreamId){
 // this is an fall back mech for snapshotting the engine 
  console.log("[Engine snapshot was not found bro ] , trying back with the postgress fallback mech");
  await bootstrapEngine();
}else{
  // still this is the untracted data that is in between the snapshots 
  await replayStreamCatchUp(clientRead , lastSnapshotStreamId);

}

// make sure our own exchange insurance fund account exists in db, ram, and redis
//  before trades start coming in
await ensureInsuranceFundAccount();

console.log("Engine state ready . ");

console.log("starting background daemons :");

startFundingRatePoller();
startLiquidationPoller();
startBinanceWebSocket();
console.log("all the backgrouund daemons are now working here ");

let isSnapshotting = false;
setInterval(async () => {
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
}, 5 * 60 * 1000);

let isShuttingDown = false;
const handleShutDown = async () => {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n [Engine Shutdown] Signal received, waiting for in-flight lock before snapshot...`);

  try {
    await withEngineLock(async () => {
      if (lastProcessedEntryId !== "0-0") {
        await takeEngineSnapShot(clientRead, lastProcessedEntryId);
      }
    });
  } catch (err) {
    console.error("[Engine Shutdown Snapshot Error]:", err);
  }
  process.exit(0);
};

// when we press ctrl c then this should happen 
process.on("SIGINT" , handleShutDown);

// when an external process kills the system 

process.on("SIGTERM", handleShutDown);

console.log("ALl background daemons working . Listenting for orders..."); 

// this is the command to start the engine 
await startEngineConsumer(clientRead); 
