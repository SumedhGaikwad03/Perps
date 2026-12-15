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

  for (const m of markets) {
    const lastFill = await prisma.fill.findFirst({
      where: { marketId: m.id },
      orderBy: { createdAt: "desc" },
      select: { price: true },
    });

    const initialBook: OrderBook = {
      bids: new Map<string, PriceLevel>(),
      asks: new Map<string, PriceLevel>(),
      lastTradedPrice: lastFill
        ? (safeDecimal(lastFill.price)?.toString() ?? "0")
        : "0",
      marketId: m.id,
      baseToken: m.baseToken,
      symbol: m.symbol,
      stepSize: m.stepSize,
      tickSize: m.tickSize,
    };

    setOrderBook(m.id, initialBook);
  }
  console.log(`Engine bootstrapped ${markets.length} markets`);

  const wallets = await prisma.wallet.findMany();
  for (const w of wallets) {
    setBalance(w.userId, {
      available_bal: w.amountAvail,
      locked_bal: w.amountLocked,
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

  for (const p of positions) {
    const dSize = safeDecimal(p.size);
    if (!dSize || dSize.isZero()) continue;

    const side = dSize.gt(0) ? "LONG" : "SHORT";
    const dAbsQty = dSize.abs();
    const dParsedLev = safeDecimal(p.leverage);
    const dLev = dParsedLev?.gt(0) ? dParsedLev : new Decimal(1);
    const dNotional = dAbsQty.times(toDecimalOrZero(p.entryPrice));
    const margin = dNotional.dividedBy(dLev).toString();

    const positionObj: Position = {
      userId: p.userId,
      marketId: p.marketId,
      side,
      qty: dAbsQty.toString(),
      baseToken: p.market.baseToken,
      entryPrice: p.entryPrice,
      margin,
      leverage: dLev.toString(),
    };

    const posKey = getPositionKey(p.userId, p.marketId);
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

  for (const o of restingOrders) {
    if (!o.price) continue;

    const book = getOrderBook(o.marketId);
    if (!book) continue;

    const targetSide = o.orderSide === "BID" ? "BID" : "ASK";
    const priceKey = canonicalizePrice(o.price) ?? o.price;
    const level = getOrCreateBookPriceLevel(book, targetSide, priceKey);

    const dQty = toDecimalOrZero(o.qty);
    const dUnexecutedQty = clampZero(dQty.minus(toDecimalOrZero(o.filledQty)));
    if (dUnexecutedQty.lte(0)) continue;

    const dNotional = dQty.times(toDecimalOrZero(priceKey));
    const dInitialMargin = safeDecimal(o.initialMargin);
    const calculatedLeverage = dInitialMargin?.gt(0)
      ? Decimal.round(dNotional.dividedBy(dInitialMargin)).toString()
      : "1";

    // Postgres Order.lockedMargin reflects original full-order lock, so pro-rate remaining margin for partial fills
    const remainingLockedMargin = prorateRestoredOrderMargin(
      o.lockedMargin,
      dQty,
      dUnexecutedQty,
      o.reduceOnly,
    );

    level.orders.push({
      userId: o.userId,
      originalOrderId: o.id,
      qty: o.qty,
      filledQty: o.filledQty,
      lockedMargin: remainingLockedMargin,
      leverage: calculatedLeverage,
      reduceOnly: o.reduceOnly,
    });

    level.totalQty = toDecimalOrZero(level.totalQty)
      .plus(dUnexecutedQty)
      .toString();

    MirrorOpenOrder({
      orderId: o.id,
      userId: o.userId,
      marketId: o.marketId,
      orderType: o.orderType,
      orderSide: o.orderSide,
      price: priceKey,
      qty: o.qty,
      filledQty: o.filledQty || "0",
      status: o.status || "OPEN",
      timeInForce: o.timeInForce,
      reduceOnly: o.reduceOnly,
      initialMargin: o.initialMargin,
      lockedMargin: remainingLockedMargin,
      leverage: calculatedLeverage,
    });
  }

  console.log(`Hydrated ${restingOrders.length} resting orders`);

  for (const m of markets) {
    mirrorOrderBookDepth(m.id);
  }

  await flushDirtyBalances();
  console.log("Engine state mirrored to Redis");
}
