import { safeDecimal, toDecimalOrZero } from "common";
import { ShieldCheck } from "lucide-react";
import type React from "react";
import { useFundingCountdown } from "../../hooks/useFundingCountdown";
import { useMarketStore } from "../../stores/useMarketStore";
import type { Market } from "../../types";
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

  const dHigh24 = safeDecimal(activeMarket?.high24h);
  const dLow24 = safeDecimal(activeMarket?.low24h);
  const dVol24 = safeDecimal(activeMarket?.volume24h);
  const dInsurance = toDecimalOrZero(insuranceFundBalance);

  const rawChange = activeMarket?.priceChangePercent24h;
  const isPositive = !rawChange?.startsWith("-");

  return (
    <div className="relative z-20 shrink-0 flex min-h-[48px] w-full items-center justify-between gap-4 rounded-xl border border-borderDark bg-panel px-3.5 py-1.5">
      <div className="flex flex-1 min-w-0 items-center gap-4 lg:gap-6">
        <MarketSelector
          markets={markets}
          activeMarket={activeMarket}
          onSelectMarket={onSelectMarket}
          onOpenCreateMarket={onOpenCreateMarket}
        />

        <div className="h-6 w-px bg-borderDark shrink-0" />

        <div className="flex flex-1 min-w-0 items-center gap-4 lg:gap-6 overflow-x-auto">
          <div className="shrink-0">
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
                ? `$${displayPrice.toLocaleString(undefined, {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}`
                : "—"}
            </div>
          </div>

        <div className="shrink-0">
          <div className="text-[11px] text-slate-500">24h Change</div>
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

        <div className="hidden md:block shrink-0">
          <div className="text-[11px] text-slate-500">24h High</div>
          <div className="font-mono text-xs font-medium text-slate-200">
            {dHigh24?.gt(0)
              ? `$${dHigh24.toNumber().toLocaleString()}`
              : "—"}
          </div>
        </div>

        <div className="hidden md:block shrink-0">
          <div className="text-[11px] text-slate-500">24h Low</div>
          <div className="font-mono text-xs font-medium text-slate-200">
            {dLow24?.gt(0) ? `$${dLow24.toNumber().toLocaleString()}` : "—"}
          </div>
        </div>

        <div className="hidden lg:block shrink-0">
          <div className="text-[11px] text-slate-500">24h Volume</div>
          <div className="font-mono text-xs font-medium text-slate-200">
            {dVol24?.gt(0)
              ? `$${dVol24.toNumber().toLocaleString(undefined, {
                  maximumFractionDigits: 0,
                })}`
              : "$0"}
          </div>
        </div>

        <div className="hidden sm:block shrink-0">
          <div className="text-[11px] text-slate-500">Funding / Countdown</div>
            <div className="font-mono text-xs font-medium text-amber-300">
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
            $
            {dInsurance.toNumber().toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        </div>
      </div>
    </div>
  );
};
