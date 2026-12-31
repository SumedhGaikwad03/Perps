import { CANDLE_INTERVAL_SECONDS } from "common/trading";
import type { CandleBar, CandleInterval } from "../types";

export const TIMEFRAME_SECONDS: Record<CandleInterval, number> =
  CANDLE_INTERVAL_SECONDS;

export const DEFAULT_CHART_TIMEFRAME: CandleInterval = "15m";

// normalizes backend candle payload into ascending finite OHLCV bars safe for Lightweight Charts
export function formatCandleResponse(raw: unknown): CandleBar[] {
  if (!Array.isArray(raw)) return [];

  const byTime = new Map<number, CandleBar>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as Record<string, unknown>;
    const time = Number(row.time);
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = row.volume === undefined ? 0 : Number(row.volume);

    if (
      !Number.isFinite(time) ||
      time <= 0 ||
      !Number.isFinite(open) ||
      open <= 0 ||
      !Number.isFinite(high) ||
      high <= 0 ||
      !Number.isFinite(low) ||
      low <= 0 ||
      !Number.isFinite(close) ||
      close <= 0
    ) {
      continue;
    }

    byTime.set(Math.floor(time), {
      time: Math.floor(time),
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
    });
  }

  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

// folds a live fill or mark tick into the latest timeframe bucket without throwing on older timestamps
export function mergeTradeIntoCandles(
  candles: ReadonlyArray<CandleBar>,
  price: number,
  timestampMs: number,
  intervalSec: number,
  qty = 0,
): { nextCandles: CandleBar[]; updatedBar: CandleBar | null } {
  if (
    !Number.isFinite(price) ||
    price <= 0 ||
    !Number.isFinite(timestampMs) ||
    timestampMs <= 0 ||
    !Number.isFinite(intervalSec) ||
    intervalSec <= 0
  ) {
    return { nextCandles: [...candles], updatedBar: null };
  }

  const bucketTime = Math.floor(timestampMs / 1000 / intervalSec) * intervalSec;
  const nextCandles = [...candles];
  const lastIndex = nextCandles.length - 1;
  const lastCandle = lastIndex >= 0 ? nextCandles[lastIndex] : undefined;

  if (lastCandle && bucketTime < lastCandle.time) {
    return { nextCandles, updatedBar: null };
  }

  if (lastCandle && lastCandle.time === bucketTime) {
    const updatedBar: CandleBar = {
      time: bucketTime,
      open: lastCandle.open,
      high: Math.max(lastCandle.high, price),
      low: Math.min(lastCandle.low, price),
      close: price,
      volume: (lastCandle.volume ?? 0) + (Number.isFinite(qty) && qty > 0 ? qty : 0),
    };
    nextCandles[lastIndex] = updatedBar;
    return { nextCandles, updatedBar };
  }

  const barOpen = lastCandle ? lastCandle.close : price;
  const newBar: CandleBar = {
    time: bucketTime,
    open: barOpen,
    high: Math.max(barOpen, price),
    low: Math.min(barOpen, price),
    close: price,
    volume: Number.isFinite(qty) && qty > 0 ? qty : 0,
  };
  nextCandles.push(newBar);
  return { nextCandles, updatedBar: newBar };
}
