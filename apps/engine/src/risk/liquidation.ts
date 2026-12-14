import Decimal from "decimal.js";
import { DefaultMrr, liquidationIntervalMs } from "../config";
import { purgeUserOrderFromBook, executeReverseCloseOrder } from "../orders";
import {
  getPositionsCount,
  getMarkPricesCount,
  getAllPositions,
  getPosition,
  getOrderBook,
  getMarkPrice,
  getOrCreateBalance,
  setBalance,
  publishUserSnapshot,
} from "../state";
import type { DbEventEntry, OrderBook, Position } from "../types";
import { flushDbEvents } from "../streams/publisher";
import { calculateUnrealizedPnl } from "../positions/pnl";
import { calculateMaintenanceMargin, calculateEquity } from "./margin";
import { adlPosition } from "./adl";
import { withEngineLock } from "../utils/engineLock";
import { creditInsuranceFund } from "./insurance";
import { clampZero, safeDecimal, toDecimalOrZero } from "../utils/decimal";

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
    const userBal = getOrCreateBalance(pos.userId);
    const newAvail = toDecimalOrZero(userBal.available_bal)
      .plus(dCancelledOrderMargin)
      .toString();
    const newLocked = clampZero(
      toDecimalOrZero(userBal.locked_bal).minus(dCancelledOrderMargin),
    ).toString();

    setBalance(pos.userId, {
      available_bal: newAvail,
      locked_bal: newLocked,
    });

    dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId: pos.userId,
        amountAvail: newAvail,
        amountLocked: newLocked,
      },
    });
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

  // 3. Attempt to close against the orderbook with a reverse IOC order at bankruptcy price.
  await executeReverseCloseOrder({
    userId: pos.userId,
    marketId: pos.marketId,
    qty: pos.qty,
    limitPrice: dBankruptcyPrice.toString(),
    dbEvents,
  });

  // Fall back to ADL against profitable opposing traders if the book could not absorb the full size.
  const remainingPosition = getPosition(posKey);
  if (remainingPosition && new Decimal(remainingPosition.qty).gt(0)) {
    adlPosition(remainingPosition, dBankruptcyPrice, dbEvents);
  }

  // 4. Route any leftover margin surplus (filled better than bankruptcy price) to the insurance fund.
  const postCloseBal = getOrCreateBalance(pos.userId);
  const dPostCloseAvail = new Decimal(postCloseBal.available_bal);
  const dLiquidationSurplus = Decimal.max(
    0,
    dPostCloseAvail.minus(dAvailBeforeClose),
  );

  if (dLiquidationSurplus.gt(0)) {
    const availBeforeCloseStr = dAvailBeforeClose.toString();
    setBalance(pos.userId, {
      available_bal: availBeforeCloseStr,
      locked_bal: postCloseBal.locked_bal,
    });

    dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId: pos.userId,
        amountAvail: availBeforeCloseStr,
        amountLocked: postCloseBal.locked_bal,
      },
    });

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

/**
 * Starts the periodic liquidation sweep poller with overlap protection.
 */
export function startLiquidationPoller(): void {
  setInterval(async () => {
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
