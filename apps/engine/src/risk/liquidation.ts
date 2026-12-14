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

interface LiquidationMetrics {
  equity: number;
  maintenanceMargin: number;
}

/**
 * Returns liquidation metrics if the position is under-margined (equity <= maintenanceMargin),
 * or null if the position is healthy or invalid.
 */
function getLiquidationMetrics(
  pos: Position,
  markPrice: number,
): LiquidationMetrics | null {
  const entryPrice = parseFloat(pos.entryPrice);
  const initialMargin = parseFloat(pos.margin);
  const qty = parseFloat(pos.qty);

  if (qty <= 0) return null;

  const unrealizedPnl = calculateUnrealizedPnl(
    pos.side,
    entryPrice,
    markPrice,
    qty,
  );
  const equity = calculateEquity(initialMargin, unrealizedPnl);
  const maintenanceMargin = calculateMaintenanceMargin(
    qty,
    markPrice,
    DefaultMrr,
  );

  return equity <= maintenanceMargin ? { equity, maintenanceMargin } : null;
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
  const cancelledOrderMargin = purgeUserOrderFromBook(
    pos.userId,
    pos.marketId,
    book,
  );

  if (cancelledOrderMargin > 0) {
    const userBal = getOrCreateBalance(pos.userId);
    const newAvail = new Decimal(userBal.available_bal)
      .plus(cancelledOrderMargin)
      .toString();
    const newLocked = Decimal.max(
      0,
      new Decimal(userBal.locked_bal).minus(cancelledOrderMargin),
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
    adlPosition(remainingPosition, dBankruptcyPrice.toNumber(), dbEvents);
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

    dbEvents.push(...creditInsuranceFund(dLiquidationSurplus.toNumber()));
  }

  // 5. Emit liquidation event so Postgres cancels any leftover orders and closes the position.
  dbEvents.push({
    eventType: "POSITION_LIQUIDATED",
    payload: {
      // Preserved as "SUCESSS" for downstream consumer compatibility.
      status: "SUCESSS",
      userId: pos.userId,
      marketId: pos.marketId,
      equity,
      mrr: maintenanceMargin,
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

      const markPrice = parseFloat(rawPrice);
      if (!Number.isFinite(markPrice) || markPrice <= 0) continue;

      const metrics = getLiquidationMetrics(pos, markPrice);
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
