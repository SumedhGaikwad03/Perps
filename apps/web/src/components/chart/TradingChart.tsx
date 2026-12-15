import type {
  IChartApi,
  ISeriesApi,
  UTCTimestamp,
} from "lightweight-charts";
import { ColorType, createChart } from "lightweight-charts";
import { safeDecimal } from "common";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { marketService } from "../../services/api";
import { useMarketStore } from "../../stores/useMarketStore";
import type { CandleBar, CandleInterval } from "../../types";
import {
  formatCandleResponse,
  mergeTradeIntoCandles,
  TIMEFRAME_SECONDS,
} from "../../utils/candles";

const TIMEFRAMES: CandleInterval[] = ["1m", "5m", "15m", "1h", "4h", "1D"];

export const TradingChart: React.FC = () => {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const candlesRef = useRef<CandleBar[]>([]);
  const fetchSeqRef = useRef(0);

  const [activeTimeframe, setActiveTimeframe] = useState<CandleInterval>("1m");
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [hasCandles, setHasCandles] = useState(false);

  const activeMarket = useMarketStore((s) => s.activeMarket);
  const markPrice = useMarketStore((s) => s.markPrice);
  const orderbookLastPrice = useMarketStore((s) => s.orderbook.lastTradedPrice);
  const latestTrade = useMarketStore((s) => s.trades[0]);

  const activeMarketId = activeMarket?.id;

  const dLiveTrade = safeDecimal(latestTrade?.price);
  const dBookLast = safeDecimal(orderbookLastPrice);
  const dMarketLast = safeDecimal(activeMarket?.lastTradedPrice);
  const dMark = safeDecimal(markPrice);

  const currentMark = dMark?.gt(0) ? dMark.toNumber() : 0;
  const currentPerpPrice = dLiveTrade?.gt(0)
    ? dLiveTrade.toNumber()
    : dBookLast?.gt(0)
      ? dBookLast.toNumber()
      : dMarketLast?.gt(0)
        ? dMarketLast.toNumber()
        : currentMark;

  const spread =
    currentMark > 0 && currentPerpPrice > 0
      ? currentPerpPrice - currentMark
      : null;

  // initialize chart canvas and ResizeObserver once on mount
  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      autoSize: false,
      width: container.clientWidth,
      height: container.clientHeight,
      layout: {
        background: { type: ColorType.Solid, color: "#0b0e14" },
        textColor: "#94a3b8",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "#141a24" },
        horzLines: { color: "#141a24" },
      },
      crosshair: { mode: 1 },
      rightPriceScale: { borderColor: "#1e2638" },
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

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;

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
        if (entry.contentRect && chartRef.current) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0) {
            chartRef.current.applyOptions({ width, height });
          }
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      window.removeEventListener("resize", handleResize);
      resizeObserver.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
    };
  }, []);

  // fetch public Postgres OHLCV history whenever active market or timeframe changes
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series || !activeMarketId) {
      candlesRef.current = [];
      setHasCandles(false);
      return;
    }

    let cancelled = false;
    const reqSeq = ++fetchSeqRef.current;
    candlesRef.current = [];
    setHasCandles(false);
    series.setData([]);
    setIsLoadingHistory(true);

    void marketService
      .getCandles(activeMarketId, activeTimeframe, 300)
      .then((raw) => {
        if (cancelled || reqSeq !== fetchSeqRef.current) return;
        const bars = formatCandleResponse(raw);
        candlesRef.current = bars;
        setHasCandles(bars.length > 0);
        series.setData(
          bars.map((b) => ({
            time: b.time as UTCTimestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          })),
        );
      })
      .catch((err) => {
        if (!cancelled && reqSeq === fetchSeqRef.current) {
          console.warn("[TradingChart] Failed to load historical candles:", err);
        }
      })
      .finally(() => {
        if (!cancelled && reqSeq === fetchSeqRef.current) {
          setIsLoadingHistory(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeMarketId, activeTimeframe]);

  // fold live trade fills and orderbook lastTradedPrice updates into the active timeframe candle
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series || !activeMarketId) return;

    const livePrice = dLiveTrade?.gt(0)
      ? dLiveTrade.toNumber()
      : dBookLast?.gt(0)
        ? dBookLast.toNumber()
        : 0;
    if (livePrice <= 0) return;

    const intervalSec = TIMEFRAME_SECONDS[activeTimeframe];
    const tsMs = latestTrade?.timestamp ?? Date.now();
    const qtyNum = safeDecimal(latestTrade?.qty)?.toNumber() ?? 0;

    const { nextCandles, updatedBar } = mergeTradeIntoCandles(
      candlesRef.current,
      livePrice,
      tsMs,
      intervalSec,
      qtyNum,
    );
    if (!updatedBar) return;

    candlesRef.current = nextCandles;
    setHasCandles(true);
    try {
      series.update({
        time: updatedBar.time as UTCTimestamp,
        open: updatedBar.open,
        high: updatedBar.high,
        low: updatedBar.low,
        close: updatedBar.close,
      });
    } catch (err) {
      console.warn("[TradingChart] Failed to update live candle bar:", err);
    }
  }, [activeMarketId, activeTimeframe, latestTrade, dLiveTrade, dBookLast]);

  return (
    <div className="relative flex h-full w-full flex-col bg-canvas">
      {/* Timeframe & Chart Controls Header */}
      <div className="shrink-0 flex h-9 items-center justify-between border-b border-borderDark px-3">
        <div className="flex items-center gap-1 shrink-0">
          {TIMEFRAMES.map((tf) => (
            <button
              type="button"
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
              {currentPerpPrice > 0
                ? `$${currentPerpPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : "—"}
            </span>
          </div>

          <div className="hidden md:flex items-center gap-1.5">
            <span className="text-slate-400">Mark:</span>
            <span className="text-slate-300">
              {currentMark > 0
                ? `$${currentMark.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : "—"}
            </span>
          </div>

          {spread !== null && Math.abs(spread) > 0.01 && (
            <div
              className={`hidden lg:flex items-center gap-1 font-semibold ${
                spread >= 0 ? "text-bid" : "text-ask"
              }`}
            >
              <span>
                Spread: {spread >= 0 ? "+" : ""}${spread.toFixed(2)}
              </span>
            </div>
          )}

          <div className="flex items-center gap-1.5 text-slate-500">
            <span className="h-1.5 w-1.5 rounded-full bg-bid animate-pulse" />
            <span className="hidden sm:inline">Perp Fills Live</span>
          </div>
        </div>
      </div>

      {/* Chart Canvas */}
      <div className="relative min-h-0 min-w-0 flex-1 w-full h-full overflow-hidden">
        <div ref={chartContainerRef} className="w-full h-full" />
        {!hasCandles && !isLoadingHistory && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-slate-500">
            No historical trades yet — awaiting first fill
          </div>
        )}
      </div>
    </div>
  );
};
