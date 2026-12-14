import type { toEngine } from "common";
import type { EngineAckClient, OrderBook, PriceLevel } from "../types";
import { safeDecimal } from "../utils/decimal";
import {
  hasOrderBook,
  setOrderBook,
  isBaseTokenSupported,
  addMarketToBaseToken,
  getMarkPrice,
  mirrorOrderBookDepth,
} from "../state";
import { publisher } from "../streams/publisher";
import { rejectAndAck, replyAndAck } from "../streams/replies";

export async function handleCreateMarket(
  command: Extract<toEngine, { messageType: "CREATE_MARKET" }>,
  loopbackId: string,
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
      // to calauate the markprice the mark prices should only be created on top of existince market places
      // then the mark price calaultion becomes easy and secure
      // we are extracting the market here
      const { symbol, tickSize, stepSize, marketId, baseToken, slug } = command;

      // we have to check if the duplicate market even exist

      if (hasOrderBook(marketId)) {
        await rejectAndAck(clientRead, streamEntryId, loopbackId, "MARKET_ALREADY_EXISTS");
        return;
      }

      const rawBaseToken = baseToken?.toUpperCase();

      if (!rawBaseToken || !isBaseTokenSupported(rawBaseToken)) {
        console.log("this base token does not exist in the project broo");
        await rejectAndAck(
          clientRead,
          streamEntryId,
          loopbackId,
          "BASE_TOKEN_DOES_NOT_SUPPORTED",
        );
        return;
      }

      const dTickSize = safeDecimal(tickSize);
      const dStepSize = safeDecimal(stepSize);

      if (
        !dStepSize ||
        !dTickSize ||
        dTickSize.lte(0) ||
        dStepSize.lte(0)
      ) {
        await rejectAndAck(
          clientRead,
          streamEntryId,
          loopbackId,
          "THE_TICK_SIZE_IS_INVAILD_BRO",
        );
        return;
      }

      // time to piggyback the existing tokens to the already defines base tokens in the program
      addMarketToBaseToken(rawBaseToken, marketId);

      const currentMarkPrice = getMarkPrice(rawBaseToken);

      // now we have vaildated  that the engine exists then we move ahead and create an orderbook

      const newBook: OrderBook = {
        marketId,
        symbol,
        lastTradedPrice: currentMarkPrice ? parseFloat(currentMarkPrice) : 0,
        tickSize,
        stepSize,
        baseToken: rawBaseToken,
        bids: new Map<string, PriceLevel>(),
        asks: new Map<string, PriceLevel>(),
      };

      setOrderBook(marketId, newBook);

      console.log("orderBook has been created for the market ");
      // the orderbook has been created for the

      mirrorOrderBookDepth(marketId);

      await publisher.xAdd("db-events", "*", {
        eventType: "MARKET_CREATED",
        payload: JSON.stringify({
          marketId,
          symbol,
          slug,
          baseToken: baseToken,
          tickSize: tickSize,
          stepSize: stepSize,
        }),
      });

      await replyAndAck(clientRead, streamEntryId, loopbackId, "SUCCESS", {
        marketId,
        baseToken,
        symbol,
        tickSize,
        stepSize,
        status: "INTIATILISED",
      });
      return;
}
