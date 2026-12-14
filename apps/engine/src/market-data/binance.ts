import {
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  redisPubChannels,
  type MarkPricePayload,
} from "common";
import {
  getBinanceBaseToken,
  getBinanceStreams,
  setMarkPrice,
  getMarkPrice,
  getAllOrderBooks,
} from "../state";
import { publisher } from "../streams/publisher";

// connect once to binance combined ticker stream for all configured base tokens
export function startBinanceWebSocket() {
  const RESET = "\x1b[0m";
  const BRIGHT = "\x1b[1m";
  const GREEN = "\x1b[32m";
  const CYAN = "\x1b[36m";
  const MAGENTA = "\x1b[35m";
  // we retrive all the keys from the record we created

  const streams = getBinanceStreams();

  // this creates a stream url that will be used for the binace api

  const wsUrl = `wss://stream.binance.com:9443/stream?streams=${streams}`;
  // this is the url that is used to ping the binace url that we use to get data for the project

  const webSocket = new WebSocket(wsUrl);

  webSocket.onopen = () => {
    console.log(`Binance Live Feed is connected here ${wsUrl}`);
  };

  // the web socket is now connected to the project lets start to deatructre the message

  webSocket.onmessage = (event) => {
    // right now the event object has all the data that is needed

    try {
      const message = JSON.parse(event.data.toString());

      const tick = message.data;

      // we check if the message has the symbol or the closing price here
      if (!tick?.s || !tick?.c) {
        return;
      }

      const incomingToken = tick.s.toLowerCase();
      const baseToken = getBinanceBaseToken(incomingToken);
      if (!baseToken) {
        return;
      }

      // skip identical price ticks so we dont spam redis or logs when mark price didnt move bro
      if (getMarkPrice(baseToken) === tick.c) {
        return;
      }

      if (process.env.DEBUG_TICKS) {
        console.log(
          `${CYAN}[TICK]${RESET} ${tick.s.padEnd(8)} | Price: ${BRIGHT}${tick.c}${RESET}`,
        );
      }

      // update the base token price in the markprices map in binance here
      setMarkPrice(baseToken, tick.c);

      // publish real-time mark price from Binance feed to Redis
      if (publisher.isOpen) {
        publisher.hSet(redisHashKeys.marketMarkPrices, baseToken, tick.c).catch(() => {});

        const markPayloadObj: MarkPricePayload = {
          baseToken,
          markPrice: tick.c,
          timestamp: Date.now(),
        };
        const markPayload = JSON.stringify(markPayloadObj);

        publisher.publish(redisPubChannels.markPrice(baseToken), markPayload).catch(() => {});

        // broadcast for each matching orderbook
        try {
          for (const [mid, book] of getAllOrderBooks()) {
            if (book.baseToken && book.baseToken.toUpperCase() === baseToken.toUpperCase()) {
              const symbolPayloadObj: MarkPricePayload = {
                marketId: mid,
                symbol: book.symbol,
                baseToken,
                markPrice: tick.c,
                timestamp: Date.now(),
              };
              const symbolPayload = JSON.stringify(symbolPayloadObj);
              publisher.publish(redisPubChannels.markPrice(book.symbol), symbolPayload).catch(() => {});
              publisher.publish(redisPubChannels.markPrice(mid), symbolPayload).catch(() => {});
              publisher.hSet(redisHashKeys.marketMarkPrice(mid), REDIS_HASH_DATA_FIELD, tick.c).catch(() => {});
              publisher.hSet(redisHashKeys.marketMarkPrice(book.symbol), REDIS_HASH_DATA_FIELD, tick.c).catch(() => {});
            }
          }
        } catch (err) {
          console.error("[Binance] Error publishing market mark price:", err);
        }
      }

      if (process.env.DEBUG_TICKS) {
        console.log(
          `  ${GREEN}➔ [STATE UPDATE]${RESET} markPrices ➔ ${MAGENTA}${baseToken}${RESET}: ${GREEN}${tick.c}${RESET}`,
        );
        console.log(
          `The current markPrices is as follows :  ${getMarkPrice(baseToken)}`,
        );
        console.log(
          `---------------------------------------------------------------------------------------------------------------`,
        );
      }
    } catch (err) {
      console.log(`There was a internal market error`, err);
    }
  };

  webSocket.onerror = (error) => {
    console.log("binance connection error has happened", error);
  };

  webSocket.onclose = () => {
    console.log("The websocket is disconnected trying to reping in 3 sec ");

    setTimeout(() => {
      startBinanceWebSocket();
    }, 3000);
  };

  // this is the binace connection endpoint for the project
}
