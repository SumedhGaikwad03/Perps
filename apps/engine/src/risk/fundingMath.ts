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
export function clampFundingRate(fundingRate: Decimal): Decimal {
  return Decimal.min(
    Decimal.max(fundingRate, FUNDING_RATE_CLAMP.neg()),
    FUNDING_RATE_CLAMP,
  );
}

// Computes (perp - mark) / mark when both inputs are strictly positive.
export function computeSpotPremium(
  perpPrice: Decimal.Value,
  markPrice: Decimal.Value,
): Decimal | null {
  const perpDecimal = safeDecimal(perpPrice);
  const markDecimal = safeDecimal(markPrice);
  if (!perpDecimal || !markDecimal || perpDecimal.lte(0) || markDecimal.lte(0)) {
    return null;
  }
  return perpDecimal.minus(markDecimal).div(markDecimal);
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
  const averagePremium = bucket.sum.div(bucket.samples.length);
  return clampFundingRate(averagePremium);
}

// Positive rate charges LONGs to pay SHORTs; negative rate charges SHORTs to pay LONGs.
export function isFundingPayer(
  posSide: "LONG" | "SHORT",
  premiumRate: Decimal,
): boolean {
  return premiumRate.gt(0) ? posSide === "LONG" : posSide === "SHORT";
}

export function calculateFundingPayment(
  qty: Decimal.Value,
  markPrice: Decimal,
  absRate: Decimal,
): Decimal {
  return toDecimalOrZero(qty).mul(markPrice).mul(absRate);
}

// pull funding from free avail balance first, then dig into position margin, and flag bankruptcy if even that runs out
export function computePayerFundingSplit(
  availableBalance: Decimal,
  currentMargin: Decimal,
  paymentValue: Decimal,
): {
  nextAvail: Decimal;
  nextMargin: Decimal;
  marginChanged: boolean;
  collectedBeforePurge: Decimal;
  unpaidAfterMargin: Decimal;
  isBankrupt: boolean;
} {
  if (availableBalance.gte(paymentValue)) {
    return {
      nextAvail: availableBalance.minus(paymentValue),
      nextMargin: currentMargin,
      marginChanged: false,
      collectedBeforePurge: paymentValue,
      unpaidAfterMargin: new Decimal(0),
      isBankrupt: false,
    };
  }

  const shortfall = paymentValue.minus(availableBalance);
  if (currentMargin.gt(shortfall)) {
    return {
      nextAvail: new Decimal(0),
      nextMargin: currentMargin.minus(shortfall),
      marginChanged: true,
      collectedBeforePurge: paymentValue,
      unpaidAfterMargin: new Decimal(0),
      isBankrupt: false,
    };
  }

  return {
    nextAvail: new Decimal(0),
    nextMargin: new Decimal(0),
    marginChanged: true,
    collectedBeforePurge: availableBalance.plus(currentMargin),
    unpaidAfterMargin: shortfall.minus(currentMargin),
    isBankrupt: true,
  };
}

// Reconciles bad debt against collateral reclaimed from purged resting orders.
export function finalizeBankruptOrderRecovery(
  paymentValue: Decimal,
  unpaidAfterMargin: Decimal,
  collectedFromOrders: Decimal,
): {
  nextAvail: Decimal;
  collected: Decimal;
  badDebt: Decimal;
} {
  const recovered = Decimal.min(collectedFromOrders, unpaidAfterMargin);
  const badDebt = unpaidAfterMargin.minus(recovered);
  const nextAvail = collectedFromOrders.minus(recovered);
  const collected = Decimal.max(0, paymentValue.minus(badDebt));

  return { nextAvail, collected, badDebt };
}

// cap total payouts to what we actually collected (plus insurance reserve) so funding stays zero-sum
export function computeFundingPayoutScale(
  totalOwed: Decimal,
  totalCollected: Decimal,
): Decimal {
  if (totalOwed.lte(0) || totalCollected.lte(0)) {
    return new Decimal(0);
  }
  return Decimal.min(1, totalCollected.div(totalOwed));
}
