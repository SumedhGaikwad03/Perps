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
import { enqueueInternalEngineCommand, flushDbEvents } from "../streams/publisher";
import { ackStreamEntry } from "../streams/replies";
import type { DbEventEntry, EngineAckClient, OrderBook, Position } from "../types";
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
import { sweepLiquidations } from "./liquidation";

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
let isQueuingFundingSample = false;

export function exportPremiumSamples(): Array<[string, string[]]> {
  const entries: Array<[string, string[]]> = [];
  for (const [marketId, bucket] of premiumSamples.entries()) {
    entries.push([
      marketId,
      bucket.samples.map((sample) => sample.toString()),
    ]);
  }
  return entries;
}

export function restorePremiumSamples(
  entries: Array<[string, string[]]>,
): void {
  premiumSamples.clear();
  for (const [marketId, rawSamples] of entries) {
    if (!Array.isArray(rawSamples)) continue;
    const bucket = createPremiumBucket();
    for (const raw of rawSamples) {
      const dSample = safeDecimal(raw);
      if (dSample) {
        pushPremiumSample(bucket, dSample);
      }
    }
    if (bucket.samples.length > 0) {
      premiumSamples.set(marketId, bucket);
    }
  }
}

export function clearPremiumSamples(): void {
  premiumSamples.clear();
}

export function applyFundingSample(): void {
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

// pass 1: collect funding payments from payers in RAM first before paying receivers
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

// pass 2: cover any collection gap from the insurance fund and pay receivers pro-rata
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

// pass 3: force close any payer position that ran out of collateral during funding
async function closeBankruptPositions(
  bankruptQueue: BankruptPosition[],
  dMarkPrice: Decimal,
  rawPrice: string,
  dbEvents: DbEventEntry[],
  streamEntryId?: string,
): Promise<void> {
  for (const item of bankruptQueue) {
    const orderId = streamEntryId
      ? `fund:${streamEntryId}:${item.posKey}`
      : undefined;
    await forceCloseOrAdlPosition({
      userId: item.userId,
      marketId: item.marketId,
      posKey: item.posKey,
      orderId,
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

// runs hourly funding rate settlement across all markets inside the engine consumer lock
export async function runFundingSettlementStep(
  streamEntryId?: string,
): Promise<void> {
  if (getOrderBooksCount() === 0) return;

  const dbEvents: DbEventEntry[] = [];
  let settledAnyMarket = false;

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

    settledAnyMarket = true;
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
      streamEntryId,
    );

    for (const uid of affectedFundingUsers) {
      publishUserSnapshot(uid);
    }
  }

  // Funding debiting pos.margin can push payers below maintenance margin immediately.
  if (settledAnyMarket) {
    await sweepLiquidations({ streamEntryId, dbEvents });
  }

  // Flush the entire funding settlement across all markets in one atomic Redis multi() batch.
  await flushDbEvents(dbEvents);
}

export async function handleFundingSample(
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  applyFundingSample();
  await ackStreamEntry(clientRead, streamEntryId);
}

export async function handleSettleFunding(
  streamEntryId: string,
  clientRead: EngineAckClient,
): Promise<void> {
  await runFundingSettlementStep(streamEntryId);
  await ackStreamEntry(clientRead, streamEntryId);
}

// schedules 10s TWAP sample and hourly UTC-aligned funding triggers into the engine stream
export function startFundingRatePoller(): void {
  isFundingPollerStopped = false;

  if (!fundingSamplerInterval) {
    fundingSamplerInterval = setInterval(async () => {
      if (isQueuingFundingSample || isFundingPollerStopped) return;
      isQueuingFundingSample = true;
      try {
        await enqueueInternalEngineCommand({
          messageType: "FUNDING_SAMPLE",
          timestamp: Date.now(),
        });
      } catch (err) {
        console.error("[FUNDING] sampler enqueue error:", err);
      } finally {
        isQueuingFundingSample = false;
      }
    }, SAMPLE_INTERVAL_MS);
  }

  const msPerHour = 60 * 60 * 1000;

  const scheduleNextHour = () => {
    if (isFundingPollerStopped) return;
    const msUntilNextHour = msPerHour - (Date.now() % msPerHour);

    fundingHourlyTimeout = setTimeout(async () => {
      try {
        if (!isFundingPollerStopped) {
          await enqueueInternalEngineCommand({
            messageType: "SETTLE_FUNDING",
            timestamp: Date.now(),
          });
        }
      } catch (err) {
        console.error("[FUNDING] settle enqueue error:", err);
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
