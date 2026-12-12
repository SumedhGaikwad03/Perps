import { createClient } from "redis";
import { STREAM_KEY, ENGINE_GROUP } from "./src/config";
import { startBinanceWebSocket } from "./src/market-data";
import { startFundingRatePoller, startLiquidationPoller, ensureInsuranceFundAccount } from "./src/risk";
import { startEngineConsumer, publisher, replayStreamCatchUp, lastProcessedEntryId } from "./src/streams";
import { bootstrapEngine } from "./src/bootstrap/hydrate";
import { loadEngineSnapshot, takeEngineSnapShot } from "./src/state";

export { SUPPORTED_BASE_TOKEN, type BaseToken } from "./src/types";

// we iniataire two instances that would read and publish the message for this stream
const clientRead = createClient();
await Promise.all([clientRead.connect(), publisher.connect()]);

try {
  // we create am engine group if not already created
  await clientRead.xGroupCreate(STREAM_KEY, ENGINE_GROUP, "0", {
    MKSTREAM: true,
  });
} catch (error: any) {
  if (!error?.message?.includes("BUSYGROUP")) {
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

setInterval (async () => {

  if(lastProcessedEntryId !== "0-0"){
    // this means that we are ready to take the engine snapshot now 
    await takeEngineSnapShot(clientRead, lastProcessedEntryId)
    .catch(console.error);
  }
}, 5*60*1000);

const handelShutDown = async () => {

  console.log(`\n [Engine Shutdown] Signal receivied as to
     make it happen we have to snapshot the engine to a better state`);

  if(lastProcessedEntryId !== "0-0"){
    await takeEngineSnapShot(clientRead,lastProcessedEntryId)
    .catch(console.error);
  }
  process.exit(0);   
};

// when we press ctrl c then this should happen 
process.on("SIGINT" , handelShutDown);

// when an external process kills the system 

process.on("SIGTERM", handelShutDown);

console.log("ALl background daemons working . Listenting for orders..."); 

// this is the command to start the engine 
await startEngineConsumer(clientRead); 
