import { Decimal, safeDecimal } from "common";
import { DefaultMrr, liquidationIntervalMs } from "../config";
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
import { withEngineLock } from "../utils/engineLock";
import { forceCloseOrAdlPosition } from "./adl";
import { creditInsuranceFund } from "./insurance";
import { calculateEquity, calculateMaintenanceMargin } from "./margin";

interface LiquidationMetrics {
  equity: Decimal;
  maintenanceMargin: Decimal;
}

/**
 * Returns liquidation metrics if the position is under-margined (equity <= maintenanceMargin),
 * or null if the position is healthy or invalid.
 */
function getLiquidationMetrics(
  pos: Position,
  dMarkPrice: Decimal,
): LiquidationMetrics | null {
  const dQty = safeDecimal(pos.qty);
  if (!dQty || dQty.lte(0)) return null;

  const dUnrealizedPnl = calculateUnrealizedPnl(
    pos.side,
    pos.entryPrice,
    dMarkPrice,
    dQty,
  );
  const dEquity = calculateEquity(pos.margin, dUnrealizedPnl);
  const dMaintenanceMargin = calculateMaintenanceMargin(
    dQty,
    dMarkPrice,
    DefaultMrr,
  );

  return dEquity.lte(dMaintenanceMargin)
    ? { equity: dEquity, maintenanceMargin: dMaintenanceMargin }
    : null;
}

/**
 * Liquidates an under-margined position by purging resting orders,
 * attempting a reverse IOC close capped at bankruptcy price, and falling back to ADL.
 */
async function liquidatePosition(
  posKey: string,
  pos: Position,
  book: OrderBook,
  rawPrice: string,
  metrics: LiquidationMetrics,
  dbEvents: DbEventEntry[],
): Promise<void> {
  const { equity, maintenanceMargin } = metrics;

  // 1. Purge resting orders first to prevent self-matching.
  // Only unlock resting order margin from locked_bal (never subtract pos.margin from locked_bal).
  const dCancelledOrderMargin = purgeUserOrderFromBook(
    pos.userId,
    pos.marketId,
    book,
  );

  if (dCancelledOrderMargin.gt(0)) {
    adjustBalance(
      pos.userId,
      {
        availDelta: dCancelledOrderMargin,
        lockedDelta: dCancelledOrderMargin.neg(),
      },
      dbEvents,
    );
  }

  // Snapshot available balance before closing so only leftover position margin is routed to insurance.
  const dAvailBeforeClose = new Decimal(
    getOrCreateBalance(pos.userId).available_bal,
  );

  // 2. Compute bankruptcy price where position equity hits zero to avoid bad debt on a thin book.
  const dEntry = new Decimal(pos.entryPrice);
  const dMargin = new Decimal(pos.margin);
  const dQty = new Decimal(pos.qty);
  const dMarginPerUnit = dMargin.div(dQty);

  const dBankruptcyPrice =
    pos.side === "LONG"
      ? Decimal.max("0.01", dEntry.minus(dMarginPerUnit))
      : dEntry.plus(dMarginPerUnit);

  // 3. Attempt to close against the orderbook with a reverse IOC order at bankruptcy price, falling back to ADL.
  await forceCloseOrAdlPosition({
    userId: pos.userId,
    marketId: pos.marketId,
    posKey,
    qty: pos.qty,
    limitPrice: dBankruptcyPrice.toString(),
    adlPrice: dBankruptcyPrice,
    dbEvents,
  });

  // 4. Route any leftover margin surplus (filled better than bankruptcy price) to the insurance fund.
  const postCloseBal = getOrCreateBalance(pos.userId);
  const dPostCloseAvail = new Decimal(postCloseBal.available_bal);
  const dLiquidationSurplus = Decimal.max(
    0,
    dPostCloseAvail.minus(dAvailBeforeClose),
  );

  if (dLiquidationSurplus.gt(0)) {
    adjustBalance(
      pos.userId,
      { availDelta: dLiquidationSurplus.neg() },
      dbEvents,
    );

    dbEvents.push(...creditInsuranceFund(dLiquidationSurplus));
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
      markPrice: getMarkPrice(book.baseToken),
    },
  });

  console.warn(
    `[LIQUIDATION] closed ${pos.userId} ${pos.side} ${pos.qty} in ${pos.marketId} (mark: ${rawPrice}, bankruptcy: ${dBankruptcyPrice.toFixed(2)})`,
  );

  publishUserSnapshot(pos.userId);
}

/**
 * Scans all open positions under the engine lock and liquidates any whose equity <= maintenance margin.
 */
export async function sweepLiquidations(): Promise<void> {
  if (getPositionsCount() === 0 || getMarkPricesCount() === 0) return;

  await withEngineLock(async () => {
    const dbEvents: DbEventEntry[] = [];

    if (getPositionsCount() === 0 || getMarkPricesCount() === 0) return;

    // Snapshot keys first because ADL may mutate other positions in memory during iteration.
    const positionEntries = Array.from(getAllPositions());

    for (const [posKey] of positionEntries) {
      // Re-read live position in case an earlier ADL in this sweep already reduced or closed it.
      const pos = getPosition(posKey);
      if (!pos) continue;

      const book = getOrderBook(pos.marketId);
      if (!book) continue;

      const rawPrice = getMarkPrice(book.baseToken);
      if (!rawPrice) continue;

      const dMarkPrice = safeDecimal(rawPrice);
      if (!dMarkPrice || dMarkPrice.lte(0)) continue;

      const metrics = getLiquidationMetrics(pos, dMarkPrice);
      if (!metrics) continue;

      await liquidatePosition(posKey, pos, book, rawPrice, metrics, dbEvents);
    }

    await flushDbEvents(dbEvents);
  });
}

let isLiquidationSweeping = false;
let liquidationInterval: ReturnType<typeof setInterval> | null = null;

/**
 * Starts the periodic liquidation sweep poller with overlap protection.
 */
export function startLiquidationPoller(): void {
  if (liquidationInterval) return;
  liquidationInterval = setInterval(async () => {
    if (isLiquidationSweeping) return;
    isLiquidationSweeping = true;
    try {
      await sweepLiquidations();
    } catch (err) {
      console.error("[LIQUIDATION] sweep error:", err);
    } finally {
      isLiquidationSweeping = false;
    }
  }, liquidationIntervalMs);
}

export function stopLiquidationPoller(): void {
  if (liquidationInterval) {
    clearInterval(liquidationInterval);
    liquidationInterval = null;
  }
}
