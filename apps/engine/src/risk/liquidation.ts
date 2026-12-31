import { Decimal, safeDecimal } from "common";
import { DefaultMrr } from "../config";
import { purgeUserOrderFromBook } from "../orders/order-cancellation";
import { calculateUnrealizedPnl } from "../positions/pnl";
import { adjustBalance, getOrCreateBalance } from "../state/balances";
import { getOrderBook } from "../state/orderbooks";
import {
  getAllPositions,
  getPosition,
  getPositionsCount,
} from "../state/positions";
import { getMarkPrice, getMarkPricesCount } from "../state/prices";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents } from "../streams/publisher";
import type { DbEventEntry, OrderBook, Position } from "../types";
import { forceCloseOrAdlPosition } from "./adl";
import { creditInsuranceFund } from "./insurance";
import { calculateEquity, calculateMaintenanceMargin } from "./margin";

interface LiquidationMetrics {
  equity: Decimal;
  maintenanceMargin: Decimal;
}

// checks if equity <= maintenance margin; returns null when the position is still healthy bro
function getLiquidationMetrics(
  pos: Position,
  markPrice: Decimal,
): LiquidationMetrics | null {
  const positionQty = safeDecimal(pos.qty);
  if (!positionQty || positionQty.lte(0)) return null;

  const unrealizedPnl = calculateUnrealizedPnl(
    pos.side,
    pos.entryPrice,
    markPrice,
    positionQty,
  );
  const equity = calculateEquity(pos.margin, unrealizedPnl);
  const maintenanceMargin = calculateMaintenanceMargin(
    positionQty,
    markPrice,
    DefaultMrr,
  );

  return equity.lte(maintenanceMargin)
    ? { equity, maintenanceMargin }
    : null;
}

// liquidates an under-margined position: cancel resting orders, close at bankruptcy price, and ADL any leftover
async function liquidatePosition(
  posKey: string,
  pos: Position,
  book: OrderBook,
  rawPrice: string,
  metrics: LiquidationMetrics,
  dbEvents: DbEventEntry[],
  liqOrderId?: string,
): Promise<void> {
  const { equity, maintenanceMargin } = metrics;

  // 1. Purge resting orders first to prevent self-matching.
  // Only unlock resting order margin from locked_bal (never subtract pos.margin from locked_bal).
  const cancelledOrderMargin = purgeUserOrderFromBook(
    pos.userId,
    pos.marketId,
    book,
  );

  if (cancelledOrderMargin.gt(0)) {
    adjustBalance(
      pos.userId,
      {
        availDelta: cancelledOrderMargin,
        lockedDelta: cancelledOrderMargin.neg(),
      },
      dbEvents,
    );
  }

  // Snapshot available balance before closing so only leftover position margin is routed to insurance.
  const availableBeforeClose = new Decimal(
    getOrCreateBalance(pos.userId).available_bal,
  );

  // 2. Compute bankruptcy price where position equity hits zero to avoid bad debt on a thin book.
  const entryPrice = new Decimal(pos.entryPrice);
  const positionMargin = new Decimal(pos.margin);
  const positionQty = new Decimal(pos.qty);
  const marginPerUnit = positionMargin.div(positionQty);

  const bankruptcyPrice =
    pos.side === "LONG"
      ? Decimal.max("0.01", entryPrice.minus(marginPerUnit))
      : entryPrice.plus(marginPerUnit);

  // 3. Attempt to close against the orderbook with a reverse IOC order at bankruptcy price, falling back to ADL.
  await forceCloseOrAdlPosition({
    userId: pos.userId,
    marketId: pos.marketId,
    posKey,
    orderId: liqOrderId,
    qty: pos.qty,
    limitPrice: bankruptcyPrice.toString(),
    adlPrice: bankruptcyPrice,
    dbEvents,
  });

  // 4. Route any leftover margin surplus (filled better than bankruptcy price) to the insurance fund.
  const postCloseBalance = getOrCreateBalance(pos.userId);
  const postCloseAvailable = new Decimal(postCloseBalance.available_bal);
  const liquidationSurplus = Decimal.max(
    0,
    postCloseAvailable.minus(availableBeforeClose),
  );

  if (liquidationSurplus.gt(0)) {
    adjustBalance(
      pos.userId,
      { availDelta: liquidationSurplus.neg() },
      dbEvents,
    );

    dbEvents.push(...creditInsuranceFund(liquidationSurplus));
  }

  // 5. Emit liquidation event so Postgres cancels any leftover orders and closes the position.
    dbEvents.push({
    eventType: "POSITION_LIQUIDATED",
    payload: {
      // Preserved as "SUCESSS" for downstream consumer compatibility.
      status: "SUCESSS",
      userId: pos.userId,
      marketId: pos.marketId,
      equity: equity.toString(),
      mrr: maintenanceMargin.toString(),
      markPrice: rawPrice,
    },
  });

  console.warn(
    `[LIQUIDATION] closed ${pos.userId} ${pos.side} ${pos.qty} in ${pos.marketId} (mark: ${rawPrice}, bankruptcy: ${bankruptcyPrice.toFixed(2)})`,
  );

  publishUserSnapshot(pos.userId);
}

export interface SweepLiquidationsOptions {
  baseToken?: string;
  marketId?: string;
  streamEntryId?: string;
  dbEvents?: DbEventEntry[];
}

// scans open positions inside the stream consumer lock and liquidates anyone below maintenance margin
export async function sweepLiquidations(
  options?: SweepLiquidationsOptions,
): Promise<void> {
  if (getPositionsCount() === 0 || getMarkPricesCount() === 0) return;

  const dbEvents = options?.dbEvents ?? [];
  const targetBaseToken = options?.baseToken?.toUpperCase();
  const targetMarketId = options?.marketId;

  // Snapshot keys first because ADL may mutate other positions in memory during iteration.
  const positionEntries = Array.from(getAllPositions());

  for (const [posKey] of positionEntries) {
    // Re-read live position in case an earlier ADL in this sweep already reduced or closed it.
    const pos = getPosition(posKey);
    if (!pos) continue;
    if (targetMarketId && pos.marketId !== targetMarketId) continue;

    const book = getOrderBook(pos.marketId);
    if (!book) continue;
    if (targetBaseToken && book.baseToken.toUpperCase() !== targetBaseToken) {
      continue;
    }

    const rawPrice = getMarkPrice(book.baseToken);
    if (!rawPrice) continue;

    const markPriceDecimal = safeDecimal(rawPrice);
    if (!markPriceDecimal || markPriceDecimal.lte(0)) continue;

    const metrics = getLiquidationMetrics(pos, markPriceDecimal);
    if (!metrics) continue;

    const liqOrderId = options?.streamEntryId
      ? `liq:${options.streamEntryId}:${posKey}`
      : undefined;

    await liquidatePosition(
      posKey,
      pos,
      book,
      rawPrice,
      metrics,
      dbEvents,
      liqOrderId,
    );
  }

  if (!options?.dbEvents) {
    await flushDbEvents(dbEvents);
  }
}
