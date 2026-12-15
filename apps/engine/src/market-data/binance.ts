import {
  type MarkPricePayload,
  REDIS_HASH_DATA_FIELD,
  redisHashKeys,
  redisPubChannels,
} from "common";
import { getAllOrderBooks } from "../state/orderbooks";
import {
  getBinanceBaseToken,
  getBinanceStreams,
  getMarkPrice,
  setMarkPrice,
} from "../state/prices";
import { publisher } from "../streams/publisher";

const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;

let activeSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let isBinanceStopped = false;

// exponential backoff with a 30s cap and single timer so flaky Wi-Fi never spawns duplicate sockets bro
function scheduleReconnect(): void {
  if (isBinanceStopped) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const delayMs = Math.min(
    MAX_RECONNECT_DELAY_MS,
    BASE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
  );
  reconnectAttempt += 1;

  console.log(
    `Binance WebSocket disconnected, reconnecting in ${delayMs}ms (attempt ${reconnectAttempt})`,
  );

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBinanceWebSocket();
  }, delayMs);
}

function connectBinanceWebSocket(): void {
  if (isBinanceStopped) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const RESET = "\x1b[0m";
  const BRIGHT = "\x1b[1m";
  const GREEN = "\x1b[32m";
  const CYAN = "\x1b[36m";
  const MAGENTA = "\x1b[35m";

  const streams = getBinanceStreams();
  const wsUrl = `wss://stream.binance.com:9443/stream?streams=${streams}`;

  const webSocket = new WebSocket(wsUrl);
  activeSocket = webSocket;

  webSocket.onopen = () => {
    reconnectAttempt = 0;
    console.log(`Binance Live Feed is connected here ${wsUrl}`);
  };

  webSocket.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data.toString());
      const tick = message.data;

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

      setMarkPrice(baseToken, tick.c);

      if (publisher.isOpen) {
        publisher
          .hSet(redisHashKeys.marketMarkPrices, baseToken, tick.c)
          .catch(() => {});

        const markPayloadObj: MarkPricePayload = {
          baseToken,
          markPrice: tick.c,
          timestamp: Date.now(),
        };
        const markPayload = JSON.stringify(markPayloadObj);

        publisher
          .publish(redisPubChannels.markPrice(baseToken), markPayload)
          .catch(() => {});

        try {
          for (const [mid, book] of getAllOrderBooks()) {
            if (
              book.baseToken &&
              book.baseToken.toUpperCase() === baseToken.toUpperCase()
            ) {
              const symbolPayloadObj: MarkPricePayload = {
                marketId: mid,
                symbol: book.symbol,
                baseToken,
                markPrice: tick.c,
                timestamp: Date.now(),
              };
              const symbolPayload = JSON.stringify(symbolPayloadObj);
              publisher
                .publish(redisPubChannels.markPrice(book.symbol), symbolPayload)
                .catch(() => {});
              publisher
                .publish(redisPubChannels.markPrice(mid), symbolPayload)
                .catch(() => {});
              publisher
                .hSet(
                  redisHashKeys.marketMarkPrice(mid),
                  REDIS_HASH_DATA_FIELD,
                  tick.c,
                )
                .catch(() => {});
              publisher
                .hSet(
                  redisHashKeys.marketMarkPrice(book.symbol),
                  REDIS_HASH_DATA_FIELD,
                  tick.c,
                )
                .catch(() => {});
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
          "---------------------------------------------------------------------------------------------------------------",
        );
      }
    } catch (err) {
      console.log("There was a internal market error", err);
    }
  };

  webSocket.onerror = (error) => {
    console.log("binance connection error has happened", error);
  };

  webSocket.onclose = () => {
    if (activeSocket === webSocket) {
      activeSocket = null;
    }
    scheduleReconnect();
  };
}

// connect once to binance combined ticker stream for all configured base tokens
export function startBinanceWebSocket(): void {
  isBinanceStopped = false;
  reconnectAttempt = 0;
  connectBinanceWebSocket();
}

export function stopBinanceWebSocket(): void {
  isBinanceStopped = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeSocket) {
    try {
      activeSocket.close();
    } catch {
      // ignore close errors on already-closed socket
    }
    activeSocket = null;
  }
}
