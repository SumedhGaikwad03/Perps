import { safeDecimal, toDecimalOrZero } from "common";
import {
  LogOut,
  Minus,
  PieChart,
  Plus,
  ShieldCheck,
  User as UserIcon,
  Wallet,
} from "lucide-react";
import type React from "react";
import { useEffect } from "react";
import { useFundingCountdown } from "../../hooks/useFundingCountdown";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";
import type { Market } from "../../types";
import { MarketSelector } from "./MarketSelector";

interface HeaderProps {
  activePage?: "live" | "markets" | "portfolio";
  onNavigate?: (page: "live" | "markets" | "portfolio") => void;
  onSelectMarket?: (market: Market) => void;
  onOpenCreateMarket?: () => void;
  onOpenDeposit?: () => void;
  onOpenWithdraw?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activePage = "live",
  onNavigate,
  onSelectMarket,
  onOpenCreateMarket,
  onOpenDeposit,
  onOpenWithdraw,
}) => {
  const { countdown, fundingRate } = useFundingCountdown();

  const markets = useMarketStore((s) => s.markets);
  const activeMarket = useMarketStore((s) => s.activeMarket);
  const markPrice = useMarketStore((s) => s.markPrice);
  const insuranceFundBalance = useMarketStore((s) => s.insuranceFundBalance);
  const fetchInsuranceFund = useMarketStore((s) => s.fetchInsuranceFund);
  const { user, wallet, isAuthenticated, logout, openAuthModal } =
    useAuthStore();

  // poll the exchange reserve balance every 10s so traders can see live reserve balance
  useEffect(() => {
    void fetchInsuranceFund();
    const timer = setInterval(() => {
      void fetchInsuranceFund();
    }, 10000);
    return () => clearInterval(timer);
  }, [fetchInsuranceFund]);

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
  const dInsurance = toDecimalOrZero(insuranceFundBalance);
  const dAvail = toDecimalOrZero(wallet.amountAvail);

  const rawChange = activeMarket?.priceChangePercent24h;
  const isPositive = !rawChange?.startsWith("-");

  return (
    <header className="flex h-12 w-full shrink-0 items-center justify-between gap-2 border-b border-borderDark bg-panel px-3 sm:px-4">
      {/* Left: Brand + Nav + Market Selector + Key Stats */}
      <div className="flex items-center gap-2 xl:gap-3 min-w-0 overflow-hidden">
        <div className="flex items-center gap-2 shrink-0">
          <span className="h-2.5 w-2.5 rounded-full bg-bid animate-pulse shadow-sm shadow-bid" />
          <span className="text-base font-extrabold tracking-wider text-white">
            PERPS
          </span>
          <span className="rounded bg-accent/20 px-1.5 py-0.5 text-[10px] font-bold text-accent">
            MVP
          </span>
        </div>

        <div className="h-4 w-px bg-borderDark shrink-0" />

        <div className="flex items-center gap-1 rounded-lg bg-canvas p-0.5 border border-borderDark shrink-0">
          <button
            type="button"
            onClick={() => onNavigate?.("live")}
            className={`rounded px-2 py-1 text-xs font-bold transition flex items-center gap-1.5 ${
              activePage === "live"
                ? "bg-accent text-white shadow-sm"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                activePage === "live" ? "bg-emerald-400" : "bg-slate-500"
              }`}
            />
            <span>
              Live<span className="hidden 2xl:inline"> Terminal</span>
            </span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate?.("markets")}
            className={`rounded px-2 py-1 text-xs font-bold transition flex items-center gap-1.5 ${
              activePage === "markets"
                ? "bg-accent text-white shadow-sm"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <span>Markets</span>
            <span className="rounded bg-surface px-1 text-[10px] text-slate-300 font-mono">
              {markets.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate?.("portfolio")}
            className={`rounded px-2 py-1 text-xs font-bold transition flex items-center gap-1.5 ${
              activePage === "portfolio"
                ? "bg-accent text-white shadow-sm"
                : "text-slate-400 hover:text-white"
            }`}
          >
            <PieChart className="h-3 w-3" />
            <span>Portfolio</span>
          </button>
        </div>

        <div className="h-4 w-px bg-borderDark shrink-0" />

        <MarketSelector
          markets={markets}
          activeMarket={activeMarket}
          onSelectMarket={(m) => onSelectMarket?.(m)}
          onOpenCreateMarket={onOpenCreateMarket}
        />

        {/* Real-time Ticker Metrics */}
        <div className="hidden items-center gap-2 xl:gap-3 min-[1800px]:gap-4 text-xs md:flex min-w-0">
          <div className="shrink-0">
            <div className="text-[10px] text-slate-400">Mark Price</div>
            <div
              className={`font-mono font-bold ${
                isPositive ? "text-bid" : "text-ask"
              }`}
            >
              {displayPrice !== null
                ? `$${displayPrice.toLocaleString()}`
                : "—"}
            </div>
          </div>

          <div className="shrink-0">
            <div className="text-[10px] text-slate-400">24h Change</div>
            <div
              className={`font-mono font-medium ${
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

          <div className="hidden min-[1800px]:block shrink-0">
            <div className="text-[10px] text-slate-400">24h High</div>
            <div className="font-mono text-slate-200">
              {dHigh24?.gt(0)
                ? `$${dHigh24.toNumber().toLocaleString()}`
                : "—"}
            </div>
          </div>

          <div className="hidden min-[1800px]:block shrink-0">
            <div className="text-[10px] text-slate-400">24h Low</div>
            <div className="font-mono text-slate-200">
              {dLow24?.gt(0) ? `$${dLow24.toNumber().toLocaleString()}` : "—"}
            </div>
          </div>

          <div className="hidden lg:block shrink-0">
            <div className="text-[10px] text-slate-400">Funding / Countdown</div>
            <div className="font-mono text-accent">
              {fundingRate} / {countdown}
            </div>
          </div>

          <div
            className="hidden md:block shrink-0 rounded-md bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5"
            title="Exchange Reserve Account (collects 0.02% trade fees & covers bad debt)"
          >
            <div className="flex items-center gap-1 text-[10px] text-slate-300 leading-tight">
              <ShieldCheck className="h-3 w-3 text-emerald-400" />
              <span>Insurance Fund</span>
            </div>
            <div className="font-mono text-[11px] font-semibold text-emerald-400 leading-tight">
              $
              {dInsurance.toNumber().toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Right: Auth, Wallet, and On-Ramp */}
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        {isAuthenticated ? (
          <>
            <div className="flex items-center gap-2 rounded-lg border border-borderDark bg-canvas px-3 py-1 text-xs">
              <button
                type="button"
                onClick={() => onNavigate?.("portfolio")}
                title="View Portfolio & Margin"
                className="flex items-center gap-1.5 hover:text-white transition"
              >
                <Wallet className="h-3.5 w-3.5 text-accent" />
                <span className="text-slate-400">Avail:</span>
                <span className="font-mono font-bold text-white">
                  $
                  {dAvail.toNumber().toLocaleString(undefined, {
                    minimumFractionDigits: 2,
                  })}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onOpenDeposit?.()}
                title="Deposit Collateral (On-Ramp)"
                className="flex h-5 w-5 items-center justify-center rounded bg-accent/20 text-accent transition hover:bg-accent hover:text-white"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onOpenWithdraw?.()}
                title="Withdraw Collateral (Off-Ramp)"
                className="flex h-5 w-5 items-center justify-center rounded bg-ask/20 text-ask transition hover:bg-ask hover:text-white"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-300">
                {user?.username}
              </span>
              <button
                type="button"
                onClick={logout}
                title="Sign Out"
                className="rounded p-1.5 text-slate-400 transition hover:bg-surface hover:text-white"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </>
        ) : (
          <button
            type="button"
            onClick={openAuthModal}
            className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-white shadow-md shadow-accent/20 transition hover:bg-blue-600"
          >
            <UserIcon className="h-3.5 w-3.5" />
            <span>Connect / Sign In</span>
          </button>
        )}
      </div>
    </header>
  );
};
