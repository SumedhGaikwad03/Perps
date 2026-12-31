import { Decimal, safeDecimal } from "common";
import { getOrderBook, getSortedBookPrices } from "../state/orderbooks";
import type { DbEventEntry } from "../types";
import { matchAgainstBook } from "./book-matcher";
import { hasSufficientFokLiquidity, rejectFokOrder } from "./fok";
import { finalizeOrderRemainder } from "./remainder";
import { settleMatchedFills } from "./settlement";
import type { CreateOrderCommand, MatchingRunContext } from "./types";

export async function executeMatchingFunction(
  command: CreateOrderCommand,
  loopbackId: string,
  externalDbEvents?: DbEventEntry[],
  expectedLockedMargin?: Decimal,
  isInternalRiskClose = false,
) {
  const { userId, marketId, side, qty, price, orderType, leverage } = command;

  const book = getOrderBook(marketId);
  if (!book) {
    return "book not found broo";
  }

  const orderQty = new Decimal(qty);
  const parsedLeverage = safeDecimal(leverage) ?? new Decimal(1);
  const orderPrice = price
    ? (safeDecimal(price) ?? new Decimal(0))
    : (safeDecimal(book.lastTradedPrice) ?? new Decimal(0));

  // use caller-locked margin when available so MARKET orders lock exact sweep collateral instead of $0 lastTradedPrice
  const resolvedExpectedLockedMargin =
    expectedLockedMargin ??
    (command.reduceOnly
      ? new Decimal(0)
      : orderQty.times(orderPrice).dividedBy(parsedLeverage));

  const isBid = side === "BID";
  const opposingSide: "BID" | "ASK" = isBid ? "ASK" : "BID";

  const ctx: MatchingRunContext = {
    command,
    book,
    isBid,
    opposingSide,
    orderQty,
    orderPrice,
    leverage: parsedLeverage,
    expectedLockedMargin: resolvedExpectedLockedMargin,
    loopbackId,
    isInternalRiskClose,
    externalDbEvents,
    dbEvents: externalDbEvents ?? [],
    snapshotUsers: new Set<string>([userId]),
  };

  // pull cached sorted price keys instead of sorting opposingBook.keys() on every order bro
  const sortedPrices = getSortedBookPrices(book, opposingSide);
  const bestBookPrice =
    sortedPrices.length > 0 && sortedPrices[0] !== undefined
      ? safeDecimal(sortedPrices[0])
      : null;
  const canCrossBook =
    bestBookPrice !== null &&
    (orderType === "MARKET" ||
      (isBid ? bestBookPrice.lte(orderPrice) : bestBookPrice.gte(orderPrice)));

  if (
    command.timeInForce === "FOK" &&
    !hasSufficientFokLiquidity(ctx, sortedPrices, canCrossBook)
  ) {
    await rejectFokOrder(ctx);
    return;
  }

  const { fills, remainingQty } = matchAgainstBook(
    ctx,
    sortedPrices,
    canCrossBook,
  );
  settleMatchedFills(ctx, fills);
  await finalizeOrderRemainder(ctx, fills, remainingQty);
}
