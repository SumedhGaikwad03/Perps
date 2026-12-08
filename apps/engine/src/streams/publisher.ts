import { createClient } from "redis";
import { type DbEventEntry } from "../types";

// Redis client instance used by the engine to publish stream events and pub/sub messages
export const publisher = createClient();

// this is the event to publish the streams for db events in one go

export async function flushDbEvents(events : DbEventEntry[]) : Promise<void> {

    if(events.length === 0 )return ;

    // this line starts an redis trnasation 
    const tx = publisher.multi();

    for( const ev of events){

        tx.xAdd("db-events", "*", {
            eventType : ev.eventType,
            payload :JSON.stringify(ev.payload),
        });
    }
    // fire all of it in onr shot here 
    await tx.exec();
}