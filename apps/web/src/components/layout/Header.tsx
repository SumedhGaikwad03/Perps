import { toDecimalOrZero } from "common/decimal";
import { isDemoUsername } from "common/demo";
import {
  Cpu,
  LogOut,
  Minus,
  PieChart,
  Plus,
  RotateCcw,
  Sparkles,
  User as UserIcon,
  Wallet,
} from "lucide-react";
import type React from "react";
import { useEffect } from "react";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";

interface HeaderProps {
  activePage?: "live" | "markets" | "portfolio";
  onNavigate?: (page: "live" | "markets" | "portfolio") => void;
  onOpenDeposit?: () => void;
  onOpenWithdraw?: () => void;
  onOpenArchitecture?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activePage = "live",
  onNavigate,
  onOpenDeposit,
  onOpenWithdraw,
  onOpenArchitecture,
}) => {
  const markets = useMarketStore((s) => s.markets);
  const fetchInsuranceFund = useMarketStore((s) => s.fetchInsuranceFund);
  const wsConnected = useMarketStore((s) => s.wsConnected);
  const {
    user,
    wallet,
    isAuthenticated,
    demoLoading,
    loginAsDemo,
    logout,
    openAuthModal,
  } = useAuthStore();

  // Poll the exchange reserve balance every 10s cleanly
  useEffect(() => {
    void fetchInsuranceFund();
    const reserveTimer = setInterval(() => {
      void fetchInsuranceFund();
    }, 10000);
    return () => {
      clearInterval(reserveTimer);
    };
  }, [fetchInsuranceFund]);

  const dAvail = toDecimalOrZero(wallet.amountAvail);
  const isDemoAccount = Boolean(user?.username && isDemoUsername(user.username));

  return (
    <header className="flex w-full shrink-0 flex-col bg-canvas">
      <div className="flex h-12 w-full items-center justify-between gap-2 px-3 sm:px-4">
        {/* Left: PackBag Brand + Desktop Navigation */}
        <div className="flex items-center gap-2 sm:gap-4 min-w-0">
          <button
            type="button"
            onClick={() => onNavigate?.("live")}
            className="flex items-center gap-2 shrink-0 group"
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-borderDark bg-panel">
              <svg
                viewBox="0 0 32 32"
                fill="none"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path
                  d="M7 23V9H16.5C19.5376 9 22 11.2386 22 14C22 16.7614 19.5376 19 16.5 19H11.5"
                  stroke="#00C278"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M15.5 14H20.5C22.9853 14 25 15.7909 25 18C25 20.2091 22.9853 22 20.5 22H14"
                  stroke="#FFFFFF"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <span className="text-sm sm:text-base font-bold tracking-tight text-white">
              PackBag
            </span>
          </button>

          <nav className="hidden md:flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate?.("live")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition flex items-center gap-1.5 ${
                activePage === "live"
                  ? "bg-surface text-white"
                  : "text-slate-400 hover:bg-surface/50 hover:text-white"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  activePage === "live" ? "bg-bid" : "bg-slate-600"
                }`}
              />
              <span>Trade</span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate?.("markets")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition flex items-center gap-1.5 ${
                activePage === "markets"
                  ? "bg-surface text-white"
                  : "text-slate-400 hover:bg-surface/50 hover:text-white"
              }`}
            >
              <span>Markets</span>
              <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[10px] font-mono leading-none text-slate-300">
                {markets.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onNavigate?.("portfolio")}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition flex items-center gap-1.5 ${
                activePage === "portfolio"
                  ? "bg-surface text-white"
                  : "text-slate-400 hover:bg-surface/50 hover:text-white"
              }`}
            >
              <PieChart className="h-3 w-3" />
              <span>Portfolio</span>
            </button>
          </nav>
        </div>

      {/* Right: Telemetry, Engine Specs, Wallet & Auth */}
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onOpenArchitecture}
          title="View PackBag Engine Architecture & Live Telemetry"
          className="hidden md:flex items-center gap-1.5 rounded-lg border border-borderDark bg-panel px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:bg-surface hover:text-white"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              wsConnected ? "bg-bid" : "bg-amber-400"
            }`}
          />
          <Cpu className="h-3.5 w-3.5 text-slate-400" />
          <span>Engine Specs</span>
        </button>

        {isAuthenticated ? (
          <>
            <div className="flex items-center gap-1.5 sm:gap-2 rounded-lg border border-borderDark bg-panel px-2.5 py-1 text-xs">
              <button
                type="button"
                onClick={() => onNavigate?.("portfolio")}
                title="View Portfolio & Margin"
                className="flex items-center gap-1.5 hover:text-white transition"
              >
                <Wallet className="h-3.5 w-3.5 text-bid" />
                <span className="hidden sm:inline text-slate-400">Avail</span>
                <span className="font-mono font-semibold text-white">
                  $
                  {dAvail.toNumber().toLocaleString(undefined, {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}
                </span>
              </button>
              <button
                type="button"
                onClick={onOpenDeposit}
                title="Add Paper Margin (Faucet)"
                className="flex h-5 w-5 items-center justify-center rounded bg-surface text-bid transition hover:bg-bid hover:text-slate-950"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onOpenWithdraw}
                title="Withdraw Paper Margin"
                className="flex h-5 w-5 items-center justify-center rounded bg-surface text-ask transition hover:bg-ask hover:text-white"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {isDemoAccount && (
                <>
                  <span className="hidden sm:inline-flex items-center rounded-md border border-bid/25 bg-bid/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-bid">
                    Demo
                  </span>
                  <button
                    type="button"
                    onClick={() => void loginAsDemo()}
                    disabled={demoLoading}
                    title="Spin up a fresh $25,000 Demo session"
                    className="hidden lg:inline-flex items-center gap-1 rounded-lg border border-borderDark bg-panel px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:bg-surface hover:text-white disabled:opacity-50"
                  >
                    <RotateCcw
                      className={`h-3 w-3 ${demoLoading ? "animate-spin" : ""}`}
                    />
                    <span>Reset</span>
                  </button>
                </>
              )}
              <span className="hidden xl:inline text-xs font-mono text-slate-300 max-w-[120px] truncate">
                {user?.username}
              </span>
              <button
                type="button"
                onClick={logout}
                title="Sign Out"
                className="rounded-lg p-1.5 text-slate-400 transition hover:bg-surface hover:text-white"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          </>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loginAsDemo()}
              disabled={demoLoading}
              className="flex items-center gap-1.5 rounded-lg bg-white px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-black transition hover:bg-slate-200 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span className="sm:hidden">
                {demoLoading ? "Starting..." : "Demo ($25k)"}
              </span>
              <span className="hidden sm:inline">
                {demoLoading ? "Starting..." : "1-Click Demo ($25k)"}
              </span>
            </button>
            <button
              type="button"
              onClick={openAuthModal}
              className="flex items-center gap-1.5 rounded-lg bg-surface px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-surfaceHover hover:text-white"
            >
              <UserIcon className="h-3.5 w-3.5 text-slate-400" />
              <span className="hidden sm:inline">Sign In</span>
            </button>
          </div>
        )}
      </div>
      </div>

      {/* Dedicated Mobile Navigation Strip (prevents top-bar crowding/overlap below 768px) */}
      <nav
        aria-label="Mobile Navigation"
        className="flex md:hidden items-center justify-between gap-1 border-y border-borderDark/70 bg-panel/60 px-2 py-1.5"
      >
        <div className="flex flex-1 items-center gap-1">
          <button
            type="button"
            onClick={() => onNavigate?.("live")}
            className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition flex items-center justify-center gap-1.5 ${
              activePage === "live"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-white"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                activePage === "live" ? "bg-bid" : "bg-slate-600"
              }`}
            />
            <span>Trade</span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate?.("markets")}
            className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition flex items-center justify-center gap-1.5 ${
              activePage === "markets"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-white"
            }`}
          >
            <span>Markets</span>
            <span className="rounded bg-white/[0.07] px-1.5 py-0.5 text-[10px] font-mono leading-none text-slate-300">
              {markets.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => onNavigate?.("portfolio")}
            className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition flex items-center justify-center gap-1.5 ${
              activePage === "portfolio"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-white"
            }`}
          >
            <PieChart className="h-3 w-3" />
            <span>Portfolio</span>
          </button>
        </div>

        <button
          type="button"
          onClick={onOpenArchitecture}
          title="View PackBag Engine Architecture & Live Telemetry"
          className="flex shrink-0 items-center gap-1 rounded-lg border border-borderDark bg-canvas px-2 py-1.5 text-[11px] font-medium text-slate-300"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              wsConnected ? "bg-bid" : "bg-amber-400"
            }`}
          />
          <Cpu className="h-3.5 w-3.5 text-slate-400" />
        </button>
      </nav>
    </header>
  );
};
