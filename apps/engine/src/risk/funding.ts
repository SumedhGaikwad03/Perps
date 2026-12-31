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
      const parsedSample = safeDecimal(raw);
      if (parsedSample) {
        pushPremiumSample(bucket, parsedSample);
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

    const spotPremium = computeSpotPremium(
      orderbook.lastTradedPrice,
      rawMarkPrice,
    );
    if (!spotPremium) continue;

    let bucket = premiumSamples.get(marketKey);
    if (!bucket) {
      bucket = createPremiumBucket();
      premiumSamples.set(marketKey, bucket);
    }

    const clampedRate = pushPremiumSample(bucket, spotPremium);
    // only push depth snapshot to redis if the displayed funding rate actually changed bro
    const nextRate = clampedRate.toFixed(6);
    if (getPredictedFundingRate(marketKey) !== nextRate) {
      setPredictedFundingRate(marketKey, nextRate);
      mirrorOrderBookDepth(marketKey);
    }
  }
}

function resolveMarketPremiumRate(
  marketKey: string,
  perpPrice: Decimal.Value,
  markPrice: Decimal,
): Decimal {
  const bucket = premiumSamples.get(marketKey);
  let premiumRate = new Decimal(0);

  if (bucket && bucket.samples.length > 0) {
    premiumRate = bucket.sum.div(bucket.samples.length);
    bucket.samples.length = 0;
    bucket.sum = new Decimal(0);
    if (getPredictedFundingRate(marketKey) !== "0") {
      setPredictedFundingRate(marketKey, "0");
      mirrorOrderBookDepth(marketKey);
    }
  } else {
    premiumRate = computeSpotPremium(perpPrice, markPrice) ?? new Decimal(0);
  }

  return clampFundingRate(premiumRate);
}

// pass 1: collect funding payments from payers in RAM first before paying receivers
function collectFundingFromPayers(
  _marketKey: string,
  orderbook: OrderBook,
  markPrice: Decimal,
  premiumRate: Decimal,
  marketPositions: Array<[string, Position]>,
  affectedFundingUsers: Set<string>,
  dbEvents: DbEventEntry[],
): {
  totalCollected: Decimal;
  receivers: FundingReceiver[];
  bankruptQueue: BankruptPosition[];
} {
  let totalCollected = new Decimal(0);
  const receivers: FundingReceiver[] = [];
  const bankruptQueue: BankruptPosition[] = [];
  const absRate = premiumRate.abs();

  for (const [positionKey, pos] of marketPositions) {
    const positionQty = new Decimal(pos.qty);
    if (positionQty.lte(0)) continue;

    const paymentValue = calculateFundingPayment(
      positionQty,
      markPrice,
      absRate,
    );

    if (!isFundingPayer(pos.side, premiumRate)) {
      receivers.push({ userId: pos.userId, paymentValue });
      continue;
    }

    const userBalance = getBalance(pos.userId);
    if (!userBalance) continue;

    let availableBalance = new Decimal(userBalance.available_bal);
    let lockedBalance = new Decimal(userBalance.locked_bal);
    const currentMargin = new Decimal(pos.margin);

    const step = computePayerFundingSplit(
      availableBalance,
      currentMargin,
      paymentValue,
    );

    if (!step.isBankrupt) {
      availableBalance = step.nextAvail;
      totalCollected = totalCollected.plus(step.collectedBeforePurge);
      if (step.marginChanged) {
        applyPositionMarginChange(
          positionKey,
          pos,
          step.nextMargin,
          markPrice,
          dbEvents,
        );
      }
    } else {
      pos.margin = "0";

      // Purge resting orders to reclaim locked collateral toward the remaining shortfall.
      const collectedFromOrders = purgeUserOrderFromBook(
        pos.userId,
        pos.marketId,
        orderbook,
      );
      lockedBalance = Decimal.max(0, lockedBalance.minus(collectedFromOrders));

      const recovery = finalizeBankruptOrderRecovery(
        paymentValue,
        step.unpaidAfterMargin,
        collectedFromOrders,
      );
      availableBalance = recovery.nextAvail;
      totalCollected = totalCollected.plus(recovery.collected);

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

    const updatedBalance = {
      available_bal: availableBalance.toString(),
      locked_bal: lockedBalance.toString(),
    };

    setBalance(pos.userId, updatedBalance);
    affectedFundingUsers.add(pos.userId);
    pushWalletEvent(pos.userId, updatedBalance, dbEvents);
  }

  return { totalCollected, receivers, bankruptQueue };
}

// pass 2: cover any collection gap from the insurance fund and pay receivers pro-rata
function distributeFundingToReceivers(
  marketKey: string,
  initialCollected: Decimal,
  receivers: FundingReceiver[],
  affectedFundingUsers: Set<string>,
  dbEvents: DbEventEntry[],
): void {
  const totalOwed = receivers.reduce(
    (sum, receiver) => sum.plus(receiver.paymentValue),
    new Decimal(0),
  );

  let totalCollected = initialCollected;
  const fundingShortfall = Decimal.max(0, totalOwed.minus(totalCollected));

  if (fundingShortfall.gt(0)) {
    const coveredByReserve = drawFromInsuranceFund(fundingShortfall, dbEvents);
    totalCollected = totalCollected.plus(coveredByReserve);
    if (coveredByReserve.gt(0)) {
      console.warn(
        `[INSURANCE_FUND] covered $${coveredByReserve.toFixed(4)} funding bad debt in ${marketKey}`,
      );
    }
  }

  const payoutScale = computeFundingPayoutScale(totalOwed, totalCollected);
  if (payoutScale.lte(0)) return;

  for (const receiver of receivers) {
    if (!getBalance(receiver.userId)) continue;

    const actualCredit = receiver.paymentValue.mul(payoutScale);
    adjustBalance(receiver.userId, { availDelta: actualCredit }, dbEvents);
    affectedFundingUsers.add(receiver.userId);
  }
}

// pass 3: force close any payer position that ran out of collateral during funding
async function closeBankruptPositions(
  bankruptQueue: BankruptPosition[],
  markPrice: Decimal,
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
      adlPrice: markPrice,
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

    const perpPrice = safeDecimal(orderbook.lastTradedPrice);
    const markPrice = safeDecimal(rawPrice);
    if (!perpPrice || perpPrice.lte(0) || !markPrice || markPrice.lte(0)) {
      continue;
    }

    const premiumRate = resolveMarketPremiumRate(
      marketKey,
      perpPrice,
      markPrice,
    );
    const marketPositions = positionsByMarket.get(marketKey);
    if (
      premiumRate.eq(0) ||
      !marketPositions ||
      marketPositions.length === 0
    ) {
      continue;
    }

    settledAnyMarket = true;
    const affectedFundingUsers = new Set<string>();

    const { totalCollected, receivers, bankruptQueue } =
      collectFundingFromPayers(
        marketKey,
        orderbook,
        markPrice,
        premiumRate,
        marketPositions,
        affectedFundingUsers,
        dbEvents,
      );

    distributeFundingToReceivers(
      marketKey,
      totalCollected,
      receivers,
      affectedFundingUsers,
      dbEvents,
    );

    await closeBankruptPositions(
      bankruptQueue,
      markPrice,
      rawPrice,
      dbEvents,
      streamEntryId,
    );

    for (const affectedUserId of affectedFundingUsers) {
      publishUserSnapshot(affectedUserId);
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
