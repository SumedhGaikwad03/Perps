import { DEFAULT_BINANCE_FEED_MAP } from "../config";

// Map for mark prices per base token (used for liquidations and funding rates)
const markPrices = new Map<string, string>();

// latest TWAP funding rate per marketId so orderbook snapshots & UI stay in sync
const predictedFundingRates = new Map<string, string>();

export function setPredictedFundingRate(marketId: string, rate: string): void {
  predictedFundingRates.set(marketId, rate);
}

export function getPredictedFundingRate(marketId: string): string | undefined {
  return predictedFundingRates.get(marketId);
}

export function getAllPredictedFundingRates(): Array<[string, string]> {
  return Array.from(predictedFundingRates.entries());
}

export function clearPredictedFundingRates(): void {
  predictedFundingRates.clear();
}

const binanceFeedMap: Record<string, string> = { ...DEFAULT_BINANCE_FEED_MAP };

export function getMarkPrice(baseToken: string): string | undefined {
  if (!baseToken) return undefined;
  return markPrices.get(baseToken);
}

export function setMarkPrice(baseToken: string, price: string): void {
  markPrices.set(baseToken, price);
}

export function getAllMarkPrices(): Array<[string, string]> {
  return Array.from(markPrices.entries());
}

export function clearMarkPrices(): void {
  markPrices.clear();
}

export function getMarkPricesCount(): number {
  return markPrices.size;
}

export function getBinanceBaseToken(
  binanceIncoming: string,
): string | undefined {
  return binanceFeedMap[binanceIncoming.toLowerCase()];
}

export function getBinanceStreams(): string {
  return Object.keys(binanceFeedMap)
    .map((streamName) => `${streamName}@ticker`)
    .join("/");
}
