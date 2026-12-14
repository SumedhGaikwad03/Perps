// this can be called as the orchratoer file 

import WebSocket from "ws";
import axios from "axios";
import {
  isMarkPriceMessage,
  isUserMessage,
  wsChannels,
  type WsClientMessage,
  type WsServerMessage,
} from "common";
import { ExchangeClient, type BotMarket } from "./client";
import { MarketMakerBot } from "./marketMaker";
import { TakerBot } from "./takerBot";
import { API_BASE_URL, WS_URL, MM_TOKEN, TAKER_TOKEN, MM_USER_ID, TAKER_USER_ID } from "./config";

async function main() {
  console.log("==========================================");
  console.log("Starting Trading Bots ");
  console.log("==========================================");

  // create these two instances as for axios 
 const mmClient = new ExchangeClient(MM_TOKEN,MM_USER_ID);
 const takerClient = new ExchangeClient(TAKER_TOKEN,TAKER_USER_ID);


 // this is the command to fetch all the markets from the backend 

 let markets: BotMarket[] = [];

 try{
    // fetch the markets 
    const res = await axios.get(`${API_BASE_URL}/markets`);
    markets = res.data?.data || [] ;

    console.log(`Found ${markets.length} active markets`);

 }catch(err){
    console.error("failed to fetch markets bro the err was ", err);
    process.exit(1);
 }

 if(markets.length === 0 ){

    console.log("No markets found in database , so going back ");
    process.exit(0);

 }


 // time to inatalise market maker and market taker bots 
// this taker bots is an map we have faster lookups now
// string is the market id and the other thing is the class instace itself 
 const mmBots = new Map<string , MarketMakerBot>();
 const takerBots : TakerBot[]= [];

 for(const m of markets){ 

    // creates an brand new market maker bot exculsivly for this market 

   const mm = new MarketMakerBot(mmClient, m.id , m.symbol, m.baseToken, m.tickSize || "1", m.stepSize || "0.001");
   // register this bot into the map that we just created 
   mmBots.set(m.baseToken.toUpperCase(),mm);

   // this taker bot genreates rapid, randomized crossing flow 
   const taker = new TakerBot(takerClient, m.id, m.symbol, m.stepSize || "0.001");
   takerBots.push(taker);

   console.log(`[Bot Manager] Registered MM and Taker for ${m.symbol}`);
}

function connectWebSocket(){

    // pass MM_TOKEN on handshake so ws gateway routes pub:user:bot_market_maker fills straight to us bro
    const ws = new WebSocket(`${WS_URL}?token=${MM_TOKEN}`);

    ws.on("open" , () => {
        console.log("[BOT Manager] Connected to Ws Gateway");

        const channels = markets.map((m) => wsChannels.markPrice(m.baseToken));
        const subscribeMsg: WsClientMessage = { action: "subscribe", channels };

        ws.send(JSON.stringify(subscribeMsg));

        setTimeout(()=> {
            console.log("bot manager has starting Taker Bots");

            for(const taker of takerBots){

                taker.start();
            }
        },3000);

    });

     // this is the incoming mark price so that the market maker can quote 
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as WsServerMessage;

        // clear filled/cancelled MM quotes in RAM immediately when engine pushes to pub:user:bot_market_maker bro
        if (isUserMessage(msg) && msg.channel === MM_USER_ID) {
          const { data } = msg;
          if (
            data.eventType === "ORDER_CANCELLED" ||
            (data.eventType === "ORDER_UPDATE" &&
              (data.status === "FILLED" || data.status === "CANCELLED"))
          ) {
            if (data.orderId) {
              for (const bot of mmBots.values()) {
                bot.onOrderClosed(data.orderId);
              }
            }
          }
          return;
        }

        if (isMarkPriceMessage(msg)) {
          const token = msg.channel.replace("markPrice:", "").toUpperCase();
          const price = parseFloat(msg.data.markPrice || "0");
          if (price > 0 && mmBots.has(token)) {
            // this is what updates the bids and asks for thr 
            mmBots.get(token)!.onMarkPriceUpdate(price);
          }
        }
      } catch (err) {
        // Silently ignore ping or malformed frames
      }
    });
    ws.on("error", (err) => {
      console.error("[WS Gateway Error]:", err.message);
    });
    // Auto-reconnect if WS connection drops
    ws.on("close", () => {
      console.log("[WS Gateway] Disconnected. Reconnecting in 3 seconds...");
      setTimeout(connectWebSocket, 3000);
    });
  }
  
  connectWebSocket();

  // this is the function that we call for shutdown 
  const shutdown = () => {
    console.log("\n[Bot Manager] Shutting down bots cleanly...");
    for (const taker of takerBots) {
      taker.stop();
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(console.error);