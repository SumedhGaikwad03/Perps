import React, { useEffect, useRef, useState, useMemo } from "react";
import {
  createChart,
  ColorType,
  IChartApi,
  ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { useMarketStore } from "../../stores/useMarketStore";

interface CandleBar {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
}

const TIMEFRAME_SECONDS: Record<string, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
  "1D": 86400,
};

function aggregateCandles(candles: CandleBar[], intervalSec: number): CandleBar[] {
  if (intervalSec <= 60 || !candles || candles.length === 0) return candles;

  const buckets = new Map<number, CandleBar>();
  for (const c of candles) {
    if (!c || typeof c.time !== "number") continue;
    const bucketTime = (Math.floor(c.time / intervalSec) * intervalSec) as UTCTimestamp;
    const existing = buckets.get(bucketTime);
    if (!existing) {
      buckets.set(bucketTime, {
        time: bucketTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

export const TradingChart: React.FC = () => {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const candlesRef = useRef<CandleBar[]>([]);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [activeTimeframe, setActiveTimeframe] = useState("1m");

  // we extract specific values so depth book shifts dont re-render this whole chart 
  const activeMarket = useMarketStore((s) => s.activeMarket);
  const markPrice = useMarketStore((s) => s.markPrice);
  const orderbookLastPrice = useMarketStore((s) => s.orderbook.lastTradedPrice);
  const rawTradePrice = useMarketStore((s) => s.trades[0]?.price);

  // find the current perp price form trades or orderbook or fallback to markprice 
  const latestTradePrice = rawTradePrice ? parseFloat(rawTradePrice) : null;
  const orderbookPrice = orderbookLastPrice ? parseFloat(orderbookLastPrice) : null;
  const marketPerpPrice = activeMarket?.lastTradedPrice ? parseFloat(activeMarket.lastTradedPrice) : null;
  const currentMark = parseFloat(markPrice || "0");

  // check if a given price is actually sane compared to the oracle mark price bro
  // if some rogue trade or test order at 150 happened on btc, we dont want it blowing up the chart
  const isSane = (p: number | null): p is number => {
    if (!p || p <= 0) return false;
    if (currentMark > 0) {
      const diffRatio = Math.abs(p - currentMark) / currentMark;
      return diffRatio <= 0.25; // price must be within 25% of mark price bro
    }
    return true;
  };

  const currentPerpPrice = isSane(latestTradePrice)
    ? latestTradePrice
    : isSane(orderbookPrice)
    ? orderbookPrice
    : isSane(marketPerpPrice)
    ? marketPerpPrice
    : (currentMark > 0 ? currentMark : 89000);

  const spread = currentMark > 0 && currentPerpPrice > 0 ? currentPerpPrice - currentMark : null;

  useEffect(() => {
    if (!chartContainerRef.current) return;

    // Initialize Lightweight Chart
    const chart = createChart(chartContainerRef.current, {
      autoSize: false,
      width: chartContainerRef.current.clientWidth,
      height: chartContainerRef.current.clientHeight,
      layout: {
        background: { type: ColorType.Solid, color: "#0b0e14" },
        textColor: "#94a3b8",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "#141a24" },
        horzLines: { color: "#141a24" },
      },
      crosshair: {
        mode: 1,
      },
      rightPriceScale: {
        borderColor: "#1e2638",
      },
      timeScale: {
        borderColor: "#1e2638",
        timeVisible: true,
        secondsVisible: false,
      },
    });

    const candleSeries = chart.addCandlestickSeries({
      upColor: "#00e676",
      downColor: "#ff3355",
      borderVisible: false,
      wickUpColor: "#00e676",
      wickDownColor: "#ff3355",
    });

    // Persistent Candlestick Data Retrieval for Perpetual Contract Trades
    const marketSymbol = activeMarket?.symbol || "BTC_USDC";
    const storageKey = `perps_chart_perp_candles_${marketSymbol}`;
    let candleData: CandleBar[] = [];

    // anchor price should always prioritize mark price if perp price is weird bro
    const anchorPrice = currentMark > 0 ? currentMark : (currentPerpPrice > 0 ? currentPerpPrice : 89000);
    const minAllowed = anchorPrice * 0.8;
    const maxAllowed = anchorPrice * 1.2;

    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          // strictly filter out historical price outliers within ±20% of anchor price bro
          // this purges any stale 150 candles saved from previous test runs
          candleData = parsed.filter(
            (c) =>
              c &&
              typeof c.time === "number" &&
              typeof c.close === "number" &&
              c.low >= minAllowed &&
              c.high <= maxAllowed
          );
        }
      }
    } catch (err) {
      console.warn("[TradingChart] Failed to load saved candles:", err);
    }

    // If no saved history exists or if outliers wiped out history, generate clean baseline bars around anchor price bro
    if (!candleData || !Array.isArray(candleData) || candleData.length < 20) {
      const now = Math.floor(Date.now() / 60000) * 60;
      candleData = [];
      let current = anchorPrice;

      for (let i = 60; i >= 0; i--) {
        const time = (now - i * 60) as UTCTimestamp;
        const change = (Math.random() - 0.49) * (current * 0.002);
        const open = current;
        const close = Math.max(0.01, open + change);
        const high = Math.max(open, close) + Math.random() * (current * 0.001);
        const low = Math.min(open, close) - Math.random() * (current * 0.001);
        current = close;

        candleData.push({ time, open, high, low, close });
      }

      try {
        localStorage.setItem(storageKey, JSON.stringify(candleData));
      } catch (err) {
        console.warn("[TradingChart] Failed to persist initial candles:", err);
      }
    }

    candlesRef.current = candleData;
    const intervalSec = TIMEFRAME_SECONDS[activeTimeframe] || 60;
    const initialDisplay = aggregateCandles(candleData, intervalSec);
    candleSeries.setData(initialDisplay);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;

    // Handle responsive container resize via ResizeObserver and window events
    const handleResize = () => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({
          width: chartContainerRef.current.clientWidth,
          height: chartContainerRef.current.clientHeight,
        });
      }
    };

    window.addEventListener("resize", handleResize);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect && chartRef.current && chartContainerRef.current) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0) {
            chartRef.current.applyOptions({ width, height });
          }
        }
      }
    });

    if (chartContainerRef.current) {
      resizeObserver.observe(chartContainerRef.current);
    }

    return () => {
      window.removeEventListener("resize", handleResize);
      resizeObserver.disconnect();
      chart.remove();
    };
  }, [activeMarket?.id, activeMarket?.symbol]);

  // Handle Timeframe switching
  useEffect(() => {
    if (!candleSeriesRef.current || candlesRef.current.length === 0) return;
    const intervalSec = TIMEFRAME_SECONDS[activeTimeframe] || 60;
    const aggregated = aggregateCandles(candlesRef.current, intervalSec);
    try {
      candleSeriesRef.current.setData(aggregated);
    } catch (err) {
      console.warn("[TradingChart] Failed to set timeframe candle data:", err);
    }
  }, [activeTimeframe]);

  // Real-time Bar Aggregation & Persistence when executed Perp Price or trades update
  useEffect(() => {
    if (!candleSeriesRef.current || currentPerpPrice <= 0) return;

    const price = currentPerpPrice;
    const nowSec = (Math.floor(Date.now() / 60000) * 60) as UTCTimestamp; // 1-minute bucket timestamp

    const lastIndex = candlesRef.current.length - 1;
    const lastCandle = lastIndex >= 0 ? candlesRef.current[lastIndex] : null;

    // Outlier guard: discard anomalous price spikes beyond ±20%
    if (lastCandle && (price < lastCandle.close * 0.8 || price > lastCandle.close * 1.2)) {
      // check if the old lastCandle was from a corrupted or stale state (like the 150 btc bug bro)
      const anchor = currentMark > 0 ? currentMark : price;
      const lastCandleDislocated = Math.abs(lastCandle.close - anchor) / anchor > 0.25;
      const priceIsHealthy = Math.abs(price - anchor) / anchor <= 0.25;

      if (lastCandleDislocated && priceIsHealthy) {
        // time to self-heal and reset candles around the real live price bro
        candlesRef.current = [];
      } else {
        return;
      }
    }

    if (lastCandle && lastCandle.time === nowSec) {
      // Update existing 1-minute candle with executed perp price
      const updatedBar = {
        time: nowSec,
        open: lastCandle.open,
        high: Math.max(lastCandle.high, price),
        low: Math.min(lastCandle.low, price),
        close: price,
      };
      candlesRef.current[lastIndex] = updatedBar;
    } else {
      // Open a new 1-minute candle bar
      const newBar = {
        time: nowSec,
        open: lastCandle ? lastCandle.close : price,
        high: price,
        low: price,
        close: price,
      };
      candlesRef.current.push(newBar);
    }

    // Update active chart view based on selected timeframe
    const intervalSec = TIMEFRAME_SECONDS[activeTimeframe] || 60;
    const aggregated = aggregateCandles(candlesRef.current, intervalSec);
    const currentAggregatedBar = aggregated[aggregated.length - 1];
    if (currentAggregatedBar) {
      try {
        candleSeriesRef.current.update(currentAggregatedBar);
      } catch (err) {
        console.warn("[TradingChart] Failed to update live candle bar:", err);
      }
    }

    // we debounce saving candles to localstorage so disk write does not stutter the main thread bro 
    if (activeMarket?.symbol && !persistTimerRef.current) {
      persistTimerRef.current = setTimeout(() => {
        persistTimerRef.current = null;
        try {
          localStorage.setItem(
            `perps_chart_perp_candles_${activeMarket.symbol}`,
            JSON.stringify(candlesRef.current.slice(-300))
          );
        } catch (err) {
          console.warn("[TradingChart] Failed to persist live candles:", err);
        }
      }, 4000);
    }
  }, [rawTradePrice, orderbookLastPrice, activeMarket?.symbol, activeTimeframe]);

  return (
    <div className="relative flex h-full w-full flex-col bg-canvas">
      {/* Timeframe & Chart Controls Header */}
      <div className="shrink-0 flex h-9 items-center justify-between border-b border-borderDark px-3">
        <div className="flex items-center gap-1 shrink-0">
          {["1m", "5m", "15m", "1h", "4h", "1D"].map((tf) => (
            <button
              key={tf}
              onClick={() => setActiveTimeframe(tf)}
              className={`rounded px-2 py-0.5 text-xs font-semibold transition ${
                activeTimeframe === tf
                  ? "bg-accent/20 text-accent font-bold"
                  : "text-slate-400 hover:bg-surface hover:text-white"
              }`}
            >
              {tf}
            </button>
          ))}
        </div>

        {/* Perp Price vs Mark Price Ticker Badge */}
        <div className="flex items-center gap-3 text-[11px] font-mono shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="text-slate-400">Perp:</span>
            <span className="font-bold text-white">
              ${currentPerpPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </span>
          </div>

          <div className="hidden md:flex items-center gap-1.5">
            <span className="text-slate-400">Mark:</span>
            <span className="text-slate-300">
              ${currentMark > 0 ? currentMark.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—"}
            </span>
          </div>

          {spread !== null && Math.abs(spread) > 0.01 && (
            <div className={`hidden lg:flex items-center gap-1 font-semibold ${spread >= 0 ? "text-bid" : "text-ask"}`}>
              <span>Spread: {spread >= 0 ? "+" : ""}${spread.toFixed(2)}</span>
            </div>
          )}

          <div className="flex items-center gap-1.5 text-slate-500">
            <span className="h-1.5 w-1.5 rounded-full bg-bid animate-pulse" />
            <span className="hidden sm:inline">Perp Fills Live</span>
          </div>
        </div>
      </div>

      {/* Chart Canvas */}
      <div ref={chartContainerRef} className="relative min-h-0 min-w-0 flex-1 w-full h-full overflow-hidden" />
    </div>
  );
};
