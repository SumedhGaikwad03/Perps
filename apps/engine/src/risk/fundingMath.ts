import { Decimal, safeDecimal, toDecimalOrZero } from "common";

export const MAX_TWAP_SAMPLES = 360; // 1 hour at 10s intervals
export const FUNDING_RATE_CLAMP = new Decimal("0.0005");
export const SAMPLE_INTERVAL_MS = 10_000;

export interface PremiumBucket {
  samples: Decimal[];
  sum: Decimal;
}

export interface FundingReceiver {
  userId: string;
  paymentValue: Decimal;
}

export function createPremiumBucket(): PremiumBucket {
  return { samples: [], sum: new Decimal(0) };
}

// keep running average clamped between -5 bps and +5 bps so funding spikes stay bounded bro
export function clampFundingRate(dRate: Decimal): Decimal {
  return Decimal.min(Decimal.max(dRate, FUNDING_RATE_CLAMP.neg()), FUNDING_RATE_CLAMP);
}

// Computes (perp - mark) / mark when both inputs are strictly positive.
export function computeSpotPremium(
  perpPrice: Decimal.Value,
  markPrice: Decimal.Value,
): Decimal | null {
  const dPerp = safeDecimal(perpPrice);
  const dMark = safeDecimal(markPrice);
  if (!dPerp || !dMark || dPerp.lte(0) || dMark.lte(0)) {
    return null;
  }
  return dPerp.minus(dMark).div(dMark);
}

// Pushes a new sample into a bounded TWAP bucket and returns the clamped running average.
export function pushPremiumSample(
  bucket: PremiumBucket,
  spotPremium: Decimal,
  maxSamples: number = MAX_TWAP_SAMPLES,
): Decimal {
  bucket.samples.push(spotPremium);
  bucket.sum = bucket.sum.plus(spotPremium);
  if (bucket.samples.length > maxSamples) {
    const oldest = bucket.samples.shift();
    if (oldest) {
      bucket.sum = bucket.sum.minus(oldest);
    }
  }
  const dAvg = bucket.sum.div(bucket.samples.length);
  return clampFundingRate(dAvg);
}

// Positive rate charges LONGs to pay SHORTs; negative rate charges SHORTs to pay LONGs.
export function isFundingPayer(
  posSide: "LONG" | "SHORT",
  dPremiumRate: Decimal,
): boolean {
  return dPremiumRate.gt(0) ? posSide === "LONG" : posSide === "SHORT";
}

export function calculateFundingPayment(
  qty: Decimal.Value,
  dMarkPrice: Decimal,
  dAbsRate: Decimal,
): Decimal {
  return toDecimalOrZero(qty).mul(dMarkPrice).mul(dAbsRate);
}

// pull funding from free avail balance first, then dig into position margin, and flag bankruptcy if even that runs out
export function computePayerFundingSplit(
  dAvail: Decimal,
  dCurrentMargin: Decimal,
  dPaymentValue: Decimal,
): {
  nextAvail: Decimal;
  nextMargin: Decimal;
  marginChanged: boolean;
  collectedBeforePurge: Decimal;
  unpaidAfterMargin: Decimal;
  isBankrupt: boolean;
} {
  if (dAvail.gte(dPaymentValue)) {
    return {
      nextAvail: dAvail.minus(dPaymentValue),
      nextMargin: dCurrentMargin,
      marginChanged: false,
      collectedBeforePurge: dPaymentValue,
      unpaidAfterMargin: new Decimal(0),
      isBankrupt: false,
    };
  }

  const dShortfall = dPaymentValue.minus(dAvail);
  if (dCurrentMargin.gt(dShortfall)) {
    return {
      nextAvail: new Decimal(0),
      nextMargin: dCurrentMargin.minus(dShortfall),
      marginChanged: true,
      collectedBeforePurge: dPaymentValue,
      unpaidAfterMargin: new Decimal(0),
      isBankrupt: false,
    };
  }

  return {
    nextAvail: new Decimal(0),
    nextMargin: new Decimal(0),
    marginChanged: true,
    collectedBeforePurge: dAvail.plus(dCurrentMargin),
    unpaidAfterMargin: dShortfall.minus(dCurrentMargin),
    isBankrupt: true,
  };
}

// Reconciles bad debt against collateral reclaimed from purged resting orders.
export function finalizeBankruptOrderRecovery(
  dPaymentValue: Decimal,
  dUnpaidAfterMargin: Decimal,
  dCollectedFromOrders: Decimal,
): {
  nextAvail: Decimal;
  collected: Decimal;
  badDebt: Decimal;
} {
  const dRecovered = Decimal.min(dCollectedFromOrders, dUnpaidAfterMargin);
  const dBadDebt = dUnpaidAfterMargin.minus(dRecovered);
  const nextAvail = dCollectedFromOrders.minus(dRecovered);
  const collected = Decimal.max(0, dPaymentValue.minus(dBadDebt));

  return { nextAvail, collected, badDebt: dBadDebt };
}

// cap total payouts to what we actually collected (plus insurance reserve) so funding stays zero-sum
export function computeFundingPayoutScale(
  dTotalOwed: Decimal,
  dTotalCollected: Decimal,
): Decimal {
  if (dTotalOwed.lte(0) || dTotalCollected.lte(0)) {
    return new Decimal(0);
  }
  return Decimal.min(1, dTotalCollected.div(dTotalOwed));
}
