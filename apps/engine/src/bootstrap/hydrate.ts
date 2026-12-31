import { Decimal, clampZero, safeDecimal, toDecimalOrZero } from "common";
import { prisma } from "db";
import { prorateRestoredOrderMargin, setBalance } from "../state/balances";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import { MirrorOpenOrder } from "../state/openOrders";
import {
  canonicalizePrice,
  getOrCreateBookPriceLevel,
  getOrderBook,
  setOrderBook,
} from "../state/orderbooks";
import { getPositionKey, setPosition } from "../state/positions";
import { flushDirtyBalances } from "../streams/publisher";
import type { OrderBook, Position, PriceLevel } from "../types";

// fallback bootstrap from PostgreSQL when no Redis snapshot exists
export async function bootstrapEngine(): Promise<void> {
  console.log("[Engine Bootstrap] Starting state hydration from PostgreSQL");

  const markets = await prisma.market.findMany();

  for (const market of markets) {
    const lastFill = await prisma.fill.findFirst({
      where: { marketId: market.id },
      orderBy: { createdAt: "desc" },
      select: { price: true },
    });

    const initialBook: OrderBook = {
      bids: new Map<string, PriceLevel>(),
      asks: new Map<string, PriceLevel>(),
      lastTradedPrice: lastFill
        ? (safeDecimal(lastFill.price)?.toString() ?? "0")
        : "0",
      marketId: market.id,
      baseToken: market.baseToken,
      symbol: market.symbol,
      stepSize: market.stepSize,
      tickSize: market.tickSize,
    };

    setOrderBook(market.id, initialBook);
  }
  console.log(`Engine bootstrapped ${markets.length} markets`);

  const wallets = await prisma.wallet.findMany();
  for (const wallet of wallets) {
    setBalance(wallet.userId, {
      available_bal: wallet.amountAvail,
      locked_bal: wallet.amountLocked,
    });
  }
  console.log(`Hydrated ${wallets.length} wallets`);

  const positions = await prisma.position.findMany({
    where: {
      size: { not: "0" },
    },
    include: {
      market: true,
    },
  });

  for (const position of positions) {
    const signedSize = safeDecimal(position.size);
    if (!signedSize || signedSize.isZero()) continue;

    const side = signedSize.gt(0) ? "LONG" : "SHORT";
    const absQty = signedSize.abs();
    const parsedLeverage = safeDecimal(position.leverage);
    const leverage = parsedLeverage?.gt(0) ? parsedLeverage : new Decimal(1);
    const notionalValue = absQty.times(toDecimalOrZero(position.entryPrice));
    const margin = notionalValue.dividedBy(leverage).toString();

    const positionObj: Position = {
      userId: position.userId,
      marketId: position.marketId,
      side,
      qty: absQty.toString(),
      baseToken: position.market.baseToken,
      entryPrice: position.entryPrice,
      margin,
      leverage: leverage.toString(),
    };

    const posKey = getPositionKey(position.userId, position.marketId);
    setPosition(posKey, positionObj);
  }
  console.log(`Hydrated ${positions.length} positions`);

  const restingOrders = await prisma.order.findMany({
    where: {
      timeInForce: "GTC",
      status: { in: ["OPEN", "PARTIALLY_FILLED"] },
    },
    orderBy: {
      createdAt: "asc",
    },
  });

  for (const order of restingOrders) {
    if (!order.price) continue;

    const book = getOrderBook(order.marketId);
    if (!book) continue;

    const targetSide = order.orderSide === "BID" ? "BID" : "ASK";
    const priceKey = canonicalizePrice(order.price) ?? order.price;
    const level = getOrCreateBookPriceLevel(book, targetSide, priceKey);

    const orderQty = toDecimalOrZero(order.qty);
    const unexecutedQty = clampZero(
      orderQty.minus(toDecimalOrZero(order.filledQty)),
    );
    if (unexecutedQty.lte(0)) continue;

    const notionalValue = orderQty.times(toDecimalOrZero(priceKey));
    const initialMarginDecimal = safeDecimal(order.initialMargin);
    const calculatedLeverage = initialMarginDecimal?.gt(0)
      ? Decimal.round(notionalValue.dividedBy(initialMarginDecimal)).toString()
      : "1";

    // Postgres Order.lockedMargin reflects original full-order lock, so pro-rate remaining margin for partial fills
    const remainingLockedMargin = prorateRestoredOrderMargin(
      order.lockedMargin,
      orderQty,
      unexecutedQty,
      order.reduceOnly,
    );

    level.orders.push({
      userId: order.userId,
      originalOrderId: order.id,
      qty: order.qty,
      filledQty: order.filledQty,
      lockedMargin: remainingLockedMargin,
      leverage: calculatedLeverage,
      reduceOnly: order.reduceOnly,
    });

    level.totalQty = toDecimalOrZero(level.totalQty)
      .plus(unexecutedQty)
      .toString();

    MirrorOpenOrder({
      orderId: order.id,
      userId: order.userId,
      marketId: order.marketId,
      orderType: order.orderType,
      orderSide: order.orderSide,
      price: priceKey,
      qty: order.qty,
      filledQty: order.filledQty || "0",
      status: order.status || "OPEN",
      timeInForce: order.timeInForce,
      reduceOnly: order.reduceOnly,
      initialMargin: order.initialMargin,
      lockedMargin: remainingLockedMargin,
      leverage: calculatedLeverage,
    });
  }

  console.log(`Hydrated ${restingOrders.length} resting orders`);

  for (const market of markets) {
    mirrorOrderBookDepth(market.id);
  }

  await flushDirtyBalances();
  console.log("Engine state mirrored to Redis");
}
