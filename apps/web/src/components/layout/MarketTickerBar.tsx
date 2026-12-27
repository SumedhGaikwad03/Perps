import { safeDecimal, toDecimalOrZero } from "common/decimal";
import { ShieldCheck } from "lucide-react";
import type React from "react";
import { useFundingCountdown } from "../../hooks/useFundingCountdown";
import { useMarketStore } from "../../stores/useMarketStore";
import type { Market } from "../../types";
import { formatUsd, getTickDecimals } from "../../utils/format";
import { MarketSelector } from "./MarketSelector";

interface MarketTickerBarProps {
  onSelectMarket: (market: Market) => void;
  onOpenCreateMarket?: () => void;
}

export const MarketTickerBar: React.FC<MarketTickerBarProps> = ({
  onSelectMarket,
  onOpenCreateMarket,
}) => {
  const { countdown, fundingRate } = useFundingCountdown();
  const markets = useMarketStore((s) => s.markets);
  const activeMarket = useMarketStore((s) => s.activeMarket);
  const markPrice = useMarketStore((s) => s.markPrice);
  const insuranceFundBalance = useMarketStore((s) => s.insuranceFundBalance);

  const dMark = safeDecimal(markPrice);
  const dMarketFallback = safeDecimal(
    activeMarket?.markPrice || activeMarket?.lastTradedPrice,
  );
  const displayPrice = dMark?.gt(0)
    ? dMark.toNumber()
    : dMarketFallback?.gt(0)
      ? dMarketFallback.toNumber()
      : null;

  const priceDecimals = getTickDecimals(activeMarket?.tickSize);
  const dHigh24 = safeDecimal(activeMarket?.high24h);
  const dLow24 = safeDecimal(activeMarket?.low24h);
  const dVol24 = safeDecimal(activeMarket?.volume24h);
  const dInsurance = toDecimalOrZero(insuranceFundBalance);

  const rawChange = activeMarket?.priceChangePercent24h;
  const isPositive = !rawChange?.startsWith("-");

  return (
    <div className="relative z-20 shrink-0 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 lg:gap-4 rounded-xl border border-borderDark bg-panel px-3 py-2 lg:px-3.5 lg:py-1.5">
      {/* Row 1 (mobile): Market Selector + Primary Mark Price & 24h Change | Inline on desktop */}
      <div className="flex flex-1 min-w-0 flex-col lg:flex-row lg:items-center gap-2 lg:gap-6">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <MarketSelector
              markets={markets}
              activeMarket={activeMarket}
              onSelectMarket={onSelectMarket}
              onOpenCreateMarket={onOpenCreateMarket}
            />
          </div>

          <div className="flex lg:hidden items-center text-right shrink-0">
            <div>
              <div className="text-[10px] text-slate-500">Mark Price</div>
              <div
                className={`font-mono text-sm font-bold ${
                  rawChange
                    ? isPositive
                      ? "text-bid"
                      : "text-ask"
                    : "text-white"
                }`}
              >
                {displayPrice !== null
                  ? formatUsd(displayPrice, priceDecimals, priceDecimals)
                  : "—"}
              </div>
            </div>
          </div>
        </div>

        <div className="hidden lg:block h-6 w-px bg-borderDark shrink-0" />

        {/* Secondary stats: 2nd scrollable strip on < lg, part of single bar on lg+ */}
        <div className="flex flex-1 min-w-0 items-center gap-4 lg:gap-6 overflow-x-auto border-t border-borderDark/60 pt-1.5 lg:border-t-0 lg:pt-0">
          <div className="hidden lg:block shrink-0">
            <div className="text-[11px] text-slate-500">Mark Price</div>
            <div
              className={`font-mono text-sm font-bold ${
                rawChange
                  ? isPositive
                    ? "text-bid"
                    : "text-ask"
                  : "text-white"
              }`}
            >
              {displayPrice !== null
                ? formatUsd(displayPrice, priceDecimals, priceDecimals)
                : "—"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] lg:text-[11px] text-slate-500">
              24h Change
            </div>
            <div
              className={`font-mono text-xs font-semibold ${
                rawChange
                  ? isPositive
                    ? "text-bid"
                    : "text-ask"
                  : "text-slate-400"
              }`}
            >
              {rawChange || "—"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] lg:text-[11px] text-slate-500">
              24h High
            </div>
            <div className="font-mono text-xs font-medium text-slate-200">
              {dHigh24?.gt(0)
                ? formatUsd(dHigh24.toNumber(), priceDecimals, priceDecimals)
                : "—"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] lg:text-[11px] text-slate-500">
              24h Low
            </div>
            <div className="font-mono text-xs font-medium text-slate-200">
              {dLow24?.gt(0)
                ? formatUsd(dLow24.toNumber(), priceDecimals, priceDecimals)
                : "—"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] lg:text-[11px] text-slate-500">
              24h Volume
            </div>
            <div className="font-mono text-xs font-medium text-slate-200">
              {dVol24?.gt(0) ? formatUsd(dVol24.toNumber(), 2, 2) : "$0.00"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] lg:text-[11px] text-slate-500">
              Funding / Countdown
            </div>
            <div className="font-mono text-xs font-medium text-amber-300 whitespace-nowrap">
              {fundingRate} <span className="text-slate-500">/</span>{" "}
              <span className="text-slate-300">{countdown}</span>
            </div>
          </div>
        </div>
      </div>

      <div
        className="hidden xl:flex shrink-0 items-center gap-2 rounded-lg border border-borderDark bg-canvas px-2.5 py-1"
        title="Exchange Reserve Account (collects 0.02% trade fees & covers bad debt)"
      >
        <ShieldCheck className="h-3.5 w-3.5 text-bid" />
        <div className="text-[11px]">
          <span className="text-slate-400">Insurance Fund </span>
          <span className="font-mono font-semibold text-white">
            {formatUsd(dInsurance.toNumber(), 2, 2)}
          </span>
        </div>
      </div>
    </div>
  );
};
