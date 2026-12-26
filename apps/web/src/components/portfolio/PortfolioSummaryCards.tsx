import { Layers, PieChart, Shield, TrendingUp, Wallet } from "lucide-react";
import type React from "react";
import { formatSignedUsd } from "../../utils/format";
import type { PortfolioSummary } from "../../utils/marginMath";

interface PortfolioSummaryCardsProps {
  summary: PortfolioSummary;
  positionsCount: number;
}

export const PortfolioSummaryCards: React.FC<PortfolioSummaryCardsProps> = ({
  summary,
  positionsCount,
}) => {
  const {
    totalEquity,
    availableCollateral,
    totalLockedMargin,
    positionMargin,
    orderMargin,
    totalUnrealizedPnl,
    effectiveLeverage,
    liquidationBuffer,
    marginUsagePct,
  } = summary;

  const isProfitable = totalUnrealizedPnl >= 0;

  return (
    <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="rounded-xl border border-borderDark bg-panel p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium">Total Account Equity</span>
            <PieChart className="h-4 w-4 text-slate-300" />
          </div>
          <div className="mt-2 text-2xl font-black text-white font-mono">
            $
            {totalEquity.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
            <span className="text-xs font-normal text-slate-400 ml-1">
              USDC
            </span>
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            Net balance across cash, margin &amp; PnL
          </div>
        </div>

        <div className="rounded-xl border border-borderDark bg-panel p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium">Available Free Margin</span>
            <Wallet className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-black text-emerald-400 font-mono">
            $
            {availableCollateral.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            Uncommitted collateral ready to trade
          </div>
        </div>

        <div className="rounded-xl border border-borderDark bg-panel p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium">Total Locked Margin</span>
            <Layers className="h-4 w-4 text-amber-400" />
          </div>
          <div className="mt-2 text-2xl font-black text-slate-200 font-mono">
            $
            {totalLockedMargin.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 font-mono">
            $
            {positionMargin.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}{" "}
            in pos · $
            {orderMargin.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}{" "}
            in orders
          </div>
        </div>

        <div className="rounded-xl border border-borderDark bg-panel p-4 shadow-sm">
          <div className="flex items-center justify-between text-slate-400">
            <span className="text-xs font-medium">Total Unrealized PnL</span>
            <TrendingUp
              className={`h-4 w-4 ${isProfitable ? "text-bid" : "text-ask"}`}
            />
          </div>
          <div
            className={`mt-2 text-2xl font-black font-mono ${
              isProfitable ? "text-bid" : "text-ask"
            }`}
          >
            {formatSignedUsd(totalUnrealizedPnl, 2)}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">
            {positionsCount} active position{positionsCount === 1 ? "" : "s"}
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-borderDark bg-panel p-5 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Shield className="h-4 w-4 text-bid" />
              <span>Account Margin Health &amp; Risk Level</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Monitoring maintenance margin requirement (MMR 2.5%) vs account
              equity.
            </p>
          </div>

          <div className="flex items-center gap-3 font-mono text-xs">
            <div>
              <span className="text-slate-400">Effective Leverage:</span>{" "}
              <b className="text-white">{effectiveLeverage}x</b>
            </div>
            <div className="h-3 w-px bg-borderDark" />
            <div>
              <span className="text-slate-400">MMR Buffer:</span>{" "}
              <b className="text-emerald-400">
                $
                {liquidationBuffer.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </b>
            </div>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex justify-between text-xs font-mono">
            <span className="text-slate-400">Margin Utilization Ratio</span>
            <span
              className={`font-bold ${
                marginUsagePct > 80
                  ? "text-ask"
                  : marginUsagePct > 50
                    ? "text-amber-400"
                    : "text-emerald-400"
              }`}
            >
              {marginUsagePct.toFixed(1)}%{" "}
              {marginUsagePct > 80
                ? "(High Risk)"
                : marginUsagePct > 50
                  ? "(Moderate)"
                  : "(Safe)"}
            </span>
          </div>
          <div className="h-2.5 w-full rounded-full bg-canvas border border-borderDark overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                marginUsagePct > 80
                  ? "bg-ask"
                  : marginUsagePct > 50
                    ? "bg-amber-400"
                    : "bg-emerald-400"
              }`}
              style={{ width: `${Math.max(2, marginUsagePct)}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] text-slate-500 font-mono">
            <span>
              0% <span className="hidden sm:inline">(Empty)</span>
            </span>
            <span>
              50% <span className="hidden sm:inline">(Recommended Target)</span>
            </span>
            <span>
              80% <span className="hidden sm:inline">(Warning)</span>
            </span>
            <span>
              100% <span className="hidden sm:inline">(Liquidation Threshold)</span>
            </span>
          </div>
        </div>
      </div>
    </>
  );
};
