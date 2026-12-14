import Decimal from "decimal.js";
import { getOrderBook, getSortedBookPrices } from "../state";
import type { DbEventEntry } from "../types";
import { safeDecimal } from "../utils/decimal";
import { matchAgainstBook } from "./book-matcher";
import { hasSufficientFokLiquidity, rejectFokOrder } from "./fok";
import { finalizeOrderRemainder } from "./remainder";
import { settleMatchedFills } from "./settlement";
import type { CreateOrderCommand, MatchingRunContext } from "./types";

export async function executeMatchingFunction(
  command: CreateOrderCommand,
  loopbackId: string,
  externalDbEvents?: DbEventEntry[],
) {
  const { userId, marketId, side, qty, price, orderType, leverage } = command;

  const book = getOrderBook(marketId);
  if (!book) {
    return "book not found broo";
  }

  const dQty = new Decimal(qty);
  const dLeverage = safeDecimal(leverage) ?? new Decimal(1);
  const dPrice = price
    ? (safeDecimal(price) ?? new Decimal(0))
    : new Decimal(book.lastTradedPrice);
  const numPrice = dPrice.toNumber();

  const isBid = side === "BID";
  const opposingSide: "BID" | "ASK" = isBid ? "ASK" : "BID";

  const ctx: MatchingRunContext = {
    command,
    book,
    isBid,
    opposingSide,
    dQty,
    dPrice,
    numPrice,
    dLeverage,
    loopbackId,
    externalDbEvents,
    dbEvents: externalDbEvents ?? [],
    snapshotUsers: new Set<string>([userId]),
  };

  // Pull cached sorted price keys instead of sorting opposingBook.keys() on every order.
  const sortedPrices = getSortedBookPrices(book, opposingSide);
  const bestOpposingPrice =
    sortedPrices.length > 0 ? parseFloat(sortedPrices[0]!) : NaN;
  const canCrossBook =
    sortedPrices.length > 0 &&
    (orderType === "MARKET" ||
      (isBid ? bestOpposingPrice <= numPrice : bestOpposingPrice >= numPrice));

  if (
    command.timeInForce === "FOK" &&
    !hasSufficientFokLiquidity(ctx, sortedPrices, canCrossBook)
  ) {
    await rejectFokOrder(ctx);
    return;
  }

  const { fills, dRemainingQty } = matchAgainstBook(
    ctx,
    sortedPrices,
    canCrossBook,
  );
  settleMatchedFills(ctx, fills);
  await finalizeOrderRemainder(ctx, fills, dRemainingQty);
}
