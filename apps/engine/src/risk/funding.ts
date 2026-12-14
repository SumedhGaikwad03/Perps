import Decimal from "decimal.js";
import { purgeUserOrderFromBook, executeReverseCloseOrder } from "../orders";
import {
  getOrderBooksCount,
  getAllOrderBooks,
  getMarkPrice,
  getAllPositions,
  getPosition,
  getBalance,
  setPosition,
  setBalance,
  setPredictedFundingRate,
  mirrorOrderBookDepth,
  publishUserSnapshot,
} from "../state";
import type { DbEventEntry, OrderBook } from "../types";
import { applyPositionMarginChange } from "../positions";
import { flushDbEvents } from "../streams/publisher";
import { adlPosition } from "./adl";
import { withEngineLock } from "../utils/engineLock";
import { drawFromInsuranceFund } from "./insurance";

interface FundingReceiver {
  userId: string;
  paymentValue: Decimal;
}

interface BankruptPosition {
  posKey: string;
  userId: string;
  marketId: string;
  side: "LONG" | "SHORT";
  qty: string;
  badDebt: number;
}

// Stores periodic (perp - mark) / mark samples per market so a single late trade cannot skew the hour.
const premiumSamples = new Map<string, number[]>();

const MAX_TWAP_SAMPLES = 360; // 1 hour at 10s intervals
const FUNDING_RATE_CLAMP = 0.0005;
const SAMPLE_INTERVAL_MS = 10_000;

function recordFundingSample(): void {
  if (getOrderBooksCount() === 0) return;

  for (const [marketKey, orderbook] of getAllOrderBooks()) {
    const perpPrice = orderbook.lastTradedPrice;
    const rawPrice = getMarkPrice(orderbook.baseToken);
    if (!rawPrice) continue;

    const markPrice = parseFloat(rawPrice);
    if (
      !Number.isFinite(perpPrice) ||
      perpPrice <= 0 ||
      !Number.isFinite(markPrice) ||
      markPrice <= 0
    ) {
      continue;
    }

    const spotPremium = (perpPrice - markPrice) / markPrice;
    const list = premiumSamples.get(marketKey) || [];
    list.push(spotPremium);
    if (list.length > MAX_TWAP_SAMPLES) list.shift();
    premiumSamples.set(marketKey, list);

    // Mirror running TWAP into depth snapshot so the UI displays the exact engine rate.
    const avg = list.reduce((acc, v) => acc + v, 0) / list.length;
    const clamped = Math.min(
      Math.max(avg, -FUNDING_RATE_CLAMP),
      FUNDING_RATE_CLAMP,
    );
    setPredictedFundingRate(marketKey, clamped.toFixed(6));
    mirrorOrderBookDepth(marketKey);
  }
}

function resolveMarketPremiumRate(
  marketKey: string,
  perpPrice: number,
  markPrice: number,
): number {
  const samples = premiumSamples.get(marketKey);
  let premiumRate = 0;

  if (samples && samples.length > 0) {
    const sum = samples.reduce((acc, v) => acc + v, 0);
    premiumRate = sum / samples.length;
    premiumSamples.set(marketKey, []);
    setPredictedFundingRate(marketKey, "0");
    mirrorOrderBookDepth(marketKey);
  } else {
    premiumRate = markPrice > 0 ? (perpPrice - markPrice) / markPrice : 0;
  }

  return Math.min(
    Math.max(premiumRate, -FUNDING_RATE_CLAMP),
    FUNDING_RATE_CLAMP,
  );
}

/**
 * Pass 1: Collects funding payments from payers synchronously in RAM and queues DB events into dbEvents.
 */
function collectFundingFromPayers(
  marketKey: string,
  orderbook: OrderBook,
  markPrice: number,
  premiumRate: number,
  affectedFundingUsers: Set<string>,
  dbEvents: DbEventEntry[],
): {
  dTotalCollected: Decimal;
  receivers: FundingReceiver[];
  bankruptQueue: BankruptPosition[];
} {
  let dTotalCollected = new Decimal(0);
  const receivers: FundingReceiver[] = [];
  const bankruptQueue: BankruptPosition[] = [];
  const dAbsRate = new Decimal(Math.abs(premiumRate));
  const dMarkPrice = new Decimal(markPrice);

  for (const [positionKey, pos] of Array.from(getAllPositions())) {
    if (pos.marketId !== marketKey) continue;

    const dQty = new Decimal(pos.qty);
    if (dQty.lte(0)) continue;

    const dNotionalValue = dQty.mul(dMarkPrice);
    const dPaymentValue = dNotionalValue.mul(dAbsRate);

    const isPayer =
      premiumRate > 0 ? pos.side === "LONG" : pos.side === "SHORT";
    if (!isPayer) {
      receivers.push({ userId: pos.userId, paymentValue: dPaymentValue });
      continue;
    }

    const userBal = getBalance(pos.userId);
    if (!userBal) continue;

    let dAvail = new Decimal(userBal.available_bal);
    let dLocked = new Decimal(userBal.locked_bal);

    if (dAvail.gte(dPaymentValue)) {
      dAvail = dAvail.minus(dPaymentValue);
      dTotalCollected = dTotalCollected.plus(dPaymentValue);
    } else {
      const dShortfall = dPaymentValue.minus(dAvail);
      dAvail = new Decimal(0);

      const dCurrentMargin = new Decimal(pos.margin);

      // Deduct from position margin first; locked_bal only tracks resting orders.
      if (dCurrentMargin.gt(dShortfall)) {
        dTotalCollected = dTotalCollected.plus(dPaymentValue);
        applyPositionMarginChange(
          positionKey,
          pos,
          dCurrentMargin.minus(dShortfall).toNumber(),
          markPrice,
          dbEvents,
        );
      } else {
        pos.margin = "0";

        // Purge resting orders to reclaim locked collateral toward the remaining shortfall.
        const collectedAmount = purgeUserOrderFromBook(
          pos.userId,
          pos.marketId,
          orderbook,
        );
        const dCollectedFromOrders = new Decimal(collectedAmount);
        dLocked = Decimal.max(0, dLocked.minus(dCollectedFromOrders));

        const dUnpaidAfterMargin = dShortfall.minus(dCurrentMargin);
        const dRecovered = Decimal.min(
          dCollectedFromOrders,
          dUnpaidAfterMargin,
        );
        const dBadDebt = dUnpaidAfterMargin.minus(dRecovered);

        // Credit back any leftover collateral from purged orders that exceeded the debt.
        dAvail = dCollectedFromOrders.minus(dRecovered);
        dTotalCollected = dTotalCollected.plus(
          Decimal.max(0, dPaymentValue.minus(dBadDebt)),
        );

        setPosition(positionKey, pos);
        bankruptQueue.push({
          posKey: positionKey,
          userId: pos.userId,
          marketId: pos.marketId,
          side: pos.side,
          qty: pos.qty,
          badDebt: dBadDebt.toNumber(),
        });
      }
    }

    const availStr = dAvail.toString();
    const lockedStr = dLocked.toString();

    setBalance(pos.userId, {
      available_bal: availStr,
      locked_bal: lockedStr,
    });
    affectedFundingUsers.add(pos.userId);

    dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId: pos.userId,
        amountAvail: availStr,
        amountLocked: lockedStr,
      },
    });
  }

  return { dTotalCollected, receivers, bankruptQueue };
}

/**
 * Pass 2: Covers any collection shortfall from the insurance fund synchronously in RAM,
 * credits receivers proportionally, and queues DB events into dbEvents.
 */
function distributeFundingToReceivers(
  marketKey: string,
  initialCollected: Decimal,
  receivers: FundingReceiver[],
  affectedFundingUsers: Set<string>,
  dbEvents: DbEventEntry[],
): void {
  const dTotalOwed = receivers.reduce(
    (sum, r) => sum.plus(r.paymentValue),
    new Decimal(0),
  );

  let dTotalCollected = initialCollected;
  const dFundingShortfall = Decimal.max(0, dTotalOwed.minus(dTotalCollected));

  if (dFundingShortfall.gt(0)) {
    const coveredByReserve = drawFromInsuranceFund(
      dFundingShortfall.toNumber(),
      dbEvents,
    );
    dTotalCollected = dTotalCollected.plus(coveredByReserve);
    if (coveredByReserve > 0) {
      console.warn(
        `[INSURANCE_FUND] covered $${coveredByReserve.toFixed(4)} funding bad debt in ${marketKey}`,
      );
    }
  }

  const dPayoutScale =
    dTotalOwed.gt(0) && dTotalCollected.gt(0)
      ? Decimal.min(1, dTotalCollected.div(dTotalOwed))
      : new Decimal(0);

  if (dPayoutScale.lte(0)) return;

  for (const r of receivers) {
    const receiverBal = getBalance(r.userId);
    if (!receiverBal) continue;

    const dActualCredit = r.paymentValue.mul(dPayoutScale);
    const newAvail = new Decimal(receiverBal.available_bal)
      .plus(dActualCredit)
      .toString();

    setBalance(r.userId, {
      available_bal: newAvail,
      locked_bal: receiverBal.locked_bal,
    });
    affectedFundingUsers.add(r.userId);

    dbEvents.push({
      eventType: "WALLET_UPDATE",
      payload: {
        userId: r.userId,
        amountAvail: newAvail,
        amountLocked: receiverBal.locked_bal,
      },
    });
  }
}

/**
 * Pass 3: Closes positions that became insolvent during funding via reverse IOC order -> ADL fallback.
 */
async function closeBankruptPositions(
  bankruptQueue: BankruptPosition[],
  markPrice: number,
  rawPrice: string,
  dbEvents: DbEventEntry[],
): Promise<void> {
  for (const item of bankruptQueue) {
    await executeReverseCloseOrder({
      userId: item.userId,
      marketId: item.marketId,
      qty: item.qty,
      limitPrice: rawPrice,
      dbEvents,
    });

    const remaining = getPosition(item.posKey);
    if (remaining && new Decimal(remaining.qty).gt(0)) {
      adlPosition(remaining, markPrice, dbEvents);
    }

    dbEvents.push({
      eventType: "POSITION_BANKRUPT",
      payload: {
        userId: item.userId,
        marketId: item.marketId,
        side: item.side,
        qty: item.qty,
        badDebt: item.badDebt,
        // Preserved as "FUNDING_INSOLVANCY" for downstream consumer compatibility.
        reason: "FUNDING_INSOLVANCY",
      },
    });

    console.warn(
      `[FUNDING_INSOLVENCY] ${item.userId} in ${item.marketId} (badDebt: ${item.badDebt})`,
    );
  }
}

/**
 * Executes hourly funding rate settlement across all markets using TWAP premium samples
 * and a 3-pass zero-sum collection, payout, and bankruptcy cleanup under the engine lock.
 */
export async function fundingRate(): Promise<void> {
  if (getOrderBooksCount() === 0) return;

  await withEngineLock(async () => {
    if (getOrderBooksCount() === 0) return;

    const dbEvents: DbEventEntry[] = [];

    for (const [marketKey, orderbook] of getAllOrderBooks()) {
      const perpPrice = orderbook.lastTradedPrice;
      const rawPrice = getMarkPrice(orderbook.baseToken);
      if (!rawPrice) continue;

      const markPrice = parseFloat(rawPrice);
      if (
        !Number.isFinite(perpPrice) ||
        perpPrice <= 0 ||
        !Number.isFinite(markPrice) ||
        markPrice <= 0
      ) {
        continue;
      }

      const premiumRate = resolveMarketPremiumRate(
        marketKey,
        perpPrice,
        markPrice,
      );
      if (premiumRate === 0) continue;

      const affectedFundingUsers = new Set<string>();

      const { dTotalCollected, receivers, bankruptQueue } =
        collectFundingFromPayers(
          marketKey,
          orderbook,
          markPrice,
          premiumRate,
          affectedFundingUsers,
          dbEvents,
        );

      distributeFundingToReceivers(
        marketKey,
        dTotalCollected,
        receivers,
        affectedFundingUsers,
        dbEvents,
      );

      await closeBankruptPositions(bankruptQueue, markPrice, rawPrice, dbEvents);

      for (const uid of affectedFundingUsers) {
        publishUserSnapshot(uid);
      }
    }

    // Flush the entire funding settlement across all markets in one atomic Redis multi() batch.
    await flushDbEvents(dbEvents);
  });
}

/**
 * Starts the 10-second TWAP funding sampler and hourly UTC-aligned funding settlement poller.
 */
export function startFundingRatePoller(): void {
  setInterval(() => {
    recordFundingSample();
  }, SAMPLE_INTERVAL_MS);

  const msPerHour = 60 * 60 * 1000;

  const scheduleNextHour = () => {
    const msUntilNextHour = msPerHour - (Date.now() % msPerHour);

    setTimeout(async () => {
      try {
        await fundingRate();
      } catch (err) {
        console.error("[FUNDING] poller error:", err);
      } finally {
        scheduleNextHour();
      }
    }, msUntilNextHour);
  };

  scheduleNextHour();
}
