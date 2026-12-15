import { Decimal, safeDecimal } from "common";
import { purgeUserOrderFromBook } from "../orders/order-cancellation";
import { applyPositionMarginChange } from "../positions/position.service";
import { adjustBalance, getBalance, setBalance } from "../state/balances";
import { pushWalletEvent } from "../state/balances";
import { mirrorOrderBookDepth } from "../state/depthPublisher";
import { getAllOrderBooks, getOrderBooksCount } from "../state/orderbooks";
import { getAllPositions, setPosition } from "../state/positions";
import {
  getMarkPrice,
  getPredictedFundingRate,
  setPredictedFundingRate,
} from "../state/prices";
import { publishUserSnapshot } from "../state/userSnapshot";
import { flushDbEvents } from "../streams/publisher";
import type { DbEventEntry, OrderBook, Position } from "../types";
import { withEngineLock } from "../utils/engineLock";
import { forceCloseOrAdlPosition } from "./adl";
import {
  calculateFundingPayment,
  clampFundingRate,
  computeFundingPayoutScale,
  computePayerFundingSplit,
  computeSpotPremium,
  createPremiumBucket,
  finalizeBankruptOrderRecovery,
  type FundingReceiver,
  isFundingPayer,
  type PremiumBucket,
  pushPremiumSample,
  SAMPLE_INTERVAL_MS,
} from "./fundingMath";
import { drawFromInsuranceFund } from "./insurance";

interface BankruptPosition {
  posKey: string;
  userId: string;
  marketId: string;
  side: "LONG" | "SHORT";
  qty: string;
  badDebt: string;
}

// store periodic (perp - mark) / mark samples with a running sum so 10s TWAP checks stay O(1) bro
const premiumSamples = new Map<string, PremiumBucket>();

let fundingSamplerInterval: ReturnType<typeof setInterval> | null = null;
let fundingHourlyTimeout: ReturnType<typeof setTimeout> | null = null;
let isFundingPollerStopped = false;
let isSamplingFunding = false;

async function recordFundingSample(): Promise<void> {
  if (getOrderBooksCount() === 0) return;

  await withEngineLock(async () => {
    if (getOrderBooksCount() === 0) return;

    for (const [marketKey, orderbook] of getAllOrderBooks()) {
      const rawMarkPrice = getMarkPrice(orderbook.baseToken);
      if (!rawMarkPrice) continue;

      const dSpotPremium = computeSpotPremium(
        orderbook.lastTradedPrice,
        rawMarkPrice,
      );
      if (!dSpotPremium) continue;

      let bucket = premiumSamples.get(marketKey);
      if (!bucket) {
        bucket = createPremiumBucket();
        premiumSamples.set(marketKey, bucket);
      }

      const dClamped = pushPremiumSample(bucket, dSpotPremium);
      // only push depth snapshot to redis if the displayed funding rate actually changed bro
      const nextRate = dClamped.toFixed(6);
      if (getPredictedFundingRate(marketKey) !== nextRate) {
        setPredictedFundingRate(marketKey, nextRate);
        mirrorOrderBookDepth(marketKey);
      }
    }
  });
}

function resolveMarketPremiumRate(
  marketKey: string,
  perpPrice: Decimal.Value,
  dMarkPrice: Decimal,
): Decimal {
  const bucket = premiumSamples.get(marketKey);
  let dPremiumRate = new Decimal(0);

  if (bucket && bucket.samples.length > 0) {
    dPremiumRate = bucket.sum.div(bucket.samples.length);
    bucket.samples.length = 0;
    bucket.sum = new Decimal(0);
    if (getPredictedFundingRate(marketKey) !== "0") {
      setPredictedFundingRate(marketKey, "0");
      mirrorOrderBookDepth(marketKey);
    }
  } else {
    dPremiumRate =
      computeSpotPremium(perpPrice, dMarkPrice) ?? new Decimal(0);
  }

  return clampFundingRate(dPremiumRate);
}

/**
 * Pass 1: Collects funding payments from payers synchronously in RAM and queues DB events into dbEvents.
 */
function collectFundingFromPayers(
  _marketKey: string,
  orderbook: OrderBook,
  dMarkPrice: Decimal,
  dPremiumRate: Decimal,
  marketPositions: Array<[string, Position]>,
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
  const dAbsRate = dPremiumRate.abs();

  for (const [positionKey, pos] of marketPositions) {
    const dQty = new Decimal(pos.qty);
    if (dQty.lte(0)) continue;

    const dPaymentValue = calculateFundingPayment(dQty, dMarkPrice, dAbsRate);

    if (!isFundingPayer(pos.side, dPremiumRate)) {
      receivers.push({ userId: pos.userId, paymentValue: dPaymentValue });
      continue;
    }

    const userBal = getBalance(pos.userId);
    if (!userBal) continue;

    let dAvail = new Decimal(userBal.available_bal);
    let dLocked = new Decimal(userBal.locked_bal);
    const dCurrentMargin = new Decimal(pos.margin);

    const step = computePayerFundingSplit(dAvail, dCurrentMargin, dPaymentValue);

    if (!step.isBankrupt) {
      dAvail = step.nextAvail;
      dTotalCollected = dTotalCollected.plus(step.collectedBeforePurge);
      if (step.marginChanged) {
        applyPositionMarginChange(
          positionKey,
          pos,
          step.nextMargin,
          dMarkPrice,
          dbEvents,
        );
      }
    } else {
      pos.margin = "0";

      // Purge resting orders to reclaim locked collateral toward the remaining shortfall.
      const dCollectedFromOrders = purgeUserOrderFromBook(
        pos.userId,
        pos.marketId,
        orderbook,
      );
      dLocked = Decimal.max(0, dLocked.minus(dCollectedFromOrders));

      const recovery = finalizeBankruptOrderRecovery(
        dPaymentValue,
        step.unpaidAfterMargin,
        dCollectedFromOrders,
      );
      dAvail = recovery.nextAvail;
      dTotalCollected = dTotalCollected.plus(recovery.collected);

      setPosition(positionKey, pos);
      bankruptQueue.push({
        posKey: positionKey,
        userId: pos.userId,
        marketId: pos.marketId,
        side: pos.side,
        qty: pos.qty,
        badDebt: recovery.badDebt.toString(),
      });
    }

    const updatedBal = {
      available_bal: dAvail.toString(),
      locked_bal: dLocked.toString(),
    };

    setBalance(pos.userId, updatedBal);
    affectedFundingUsers.add(pos.userId);
    pushWalletEvent(pos.userId, updatedBal, dbEvents);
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
    const dCoveredByReserve = drawFromInsuranceFund(
      dFundingShortfall,
      dbEvents,
    );
    dTotalCollected = dTotalCollected.plus(dCoveredByReserve);
    if (dCoveredByReserve.gt(0)) {
      console.warn(
        `[INSURANCE_FUND] covered $${dCoveredByReserve.toFixed(4)} funding bad debt in ${marketKey}`,
      );
    }
  }

  const dPayoutScale = computeFundingPayoutScale(dTotalOwed, dTotalCollected);
  if (dPayoutScale.lte(0)) return;

  for (const r of receivers) {
    if (!getBalance(r.userId)) continue;

    const dActualCredit = r.paymentValue.mul(dPayoutScale);
    adjustBalance(r.userId, { availDelta: dActualCredit }, dbEvents);
    affectedFundingUsers.add(r.userId);
  }
}

/**
 * Pass 3: Closes positions that became insolvent during funding via reverse IOC order -> ADL fallback.
 */
async function closeBankruptPositions(
  bankruptQueue: BankruptPosition[],
  dMarkPrice: Decimal,
  rawPrice: string,
  dbEvents: DbEventEntry[],
): Promise<void> {
  for (const item of bankruptQueue) {
    await forceCloseOrAdlPosition({
      userId: item.userId,
      marketId: item.marketId,
      posKey: item.posKey,
      qty: item.qty,
      limitPrice: rawPrice,
      adlPrice: dMarkPrice,
      dbEvents,
    });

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

    // group all positions by marketId once so M markets x P positions stays O(M + P) instead of O(M * P) bro
    const positionsByMarket = new Map<string, Array<[string, Position]>>();
    for (const entry of getAllPositions()) {
      const list = positionsByMarket.get(entry[1].marketId);
      if (list) {
        list.push(entry);
      } else {
        positionsByMarket.set(entry[1].marketId, [entry]);
      }
    }

    for (const [marketKey, orderbook] of getAllOrderBooks()) {
      const rawPrice = getMarkPrice(orderbook.baseToken);
      if (!rawPrice) continue;

      const dPerpPrice = safeDecimal(orderbook.lastTradedPrice);
      const dMarkPrice = safeDecimal(rawPrice);
      if (!dPerpPrice || dPerpPrice.lte(0) || !dMarkPrice || dMarkPrice.lte(0)) {
        continue;
      }

      const dPremiumRate = resolveMarketPremiumRate(
        marketKey,
        dPerpPrice,
        dMarkPrice,
      );
      const marketPositions = positionsByMarket.get(marketKey);
      if (
        dPremiumRate.eq(0) ||
        !marketPositions ||
        marketPositions.length === 0
      ) {
        continue;
      }

      const affectedFundingUsers = new Set<string>();

      const { dTotalCollected, receivers, bankruptQueue } =
        collectFundingFromPayers(
          marketKey,
          orderbook,
          dMarkPrice,
          dPremiumRate,
          marketPositions,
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

      await closeBankruptPositions(
        bankruptQueue,
        dMarkPrice,
        rawPrice,
        dbEvents,
      );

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
  isFundingPollerStopped = false;

  if (!fundingSamplerInterval) {
    fundingSamplerInterval = setInterval(async () => {
      if (isSamplingFunding || isFundingPollerStopped) return;
      isSamplingFunding = true;
      try {
        await recordFundingSample();
      } catch (err) {
        console.error("[FUNDING] sampler error:", err);
      } finally {
        isSamplingFunding = false;
      }
    }, SAMPLE_INTERVAL_MS);
  }

  const msPerHour = 60 * 60 * 1000;

  const scheduleNextHour = () => {
    if (isFundingPollerStopped) return;
    const msUntilNextHour = msPerHour - (Date.now() % msPerHour);

    fundingHourlyTimeout = setTimeout(async () => {
      try {
        await fundingRate();
      } catch (err) {
        console.error("[FUNDING] poller error:", err);
      } finally {
        if (!isFundingPollerStopped) {
          scheduleNextHour();
        }
      }
    }, msUntilNextHour);
  };

  scheduleNextHour();
}

export function stopFundingRatePoller(): void {
  isFundingPollerStopped = true;
  if (fundingSamplerInterval) {
    clearInterval(fundingSamplerInterval);
    fundingSamplerInterval = null;
  }
  if (fundingHourlyTimeout) {
    clearTimeout(fundingHourlyTimeout);
    fundingHourlyTimeout = null;
  }
}
