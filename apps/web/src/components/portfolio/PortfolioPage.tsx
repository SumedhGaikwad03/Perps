import { isDemoUsername } from "common/demo";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  RefreshCw,
  Sparkles,
  Wallet,
} from "lucide-react";
import type React from "react";
import { useState } from "react";
import { getApiErrorMessage, orderService } from "../../services/api";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";
import { useUserStore } from "../../stores/useUserStore";
import type { OpenOrder, Position } from "../../types";
import { computePortfolioSummary } from "../../utils/marginMath";
import { CollateralTable } from "./CollateralTable";
import { PortfolioOpenOrdersTable } from "./PortfolioOpenOrdersTable";
import { PortfolioPositionsTable } from "./PortfolioPositionsTable";
import { PortfolioSummaryCards } from "./PortfolioSummaryCards";

interface PortfolioPageProps {
  onOpenDeposit: () => void;
  onOpenWithdraw?: () => void;
  onNavigateToLive: (symbol?: string) => void;
}

export const PortfolioPage: React.FC<PortfolioPageProps> = ({
  onOpenDeposit,
  onOpenWithdraw,
  onNavigateToLive,
}) => {
  const {
    wallet,
    user,
    isAuthenticated,
    demoLoading,
    demoError,
    loginAsDemo,
    openAuthModal,
  } = useAuthStore();
  const { positions, openOrders, fetchLiveUser } = useUserStore();
  const markets = useMarketStore((s) => s.markets);
  const markPrice = useMarketStore((s) => s.markPrice);
  const activeMarket = useMarketStore((s) => s.activeMarket);

  const [closingMarketId, setClosingMarketId] = useState<string | null>(null);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await fetchLiveUser();
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleClosePosition = async (pos: Position) => {
    setClosingMarketId(pos.marketId);
    setActionError(null);
    try {
      const res = await orderService.exitPosition(pos.marketId, pos.qty);
      if (
        res?.result?.status === "CANCELLED" &&
        (!res.result?.fills || res.result.fills.length === 0)
      ) {
        setActionError(
          "Close failed: No counterparty resting orders. Place a Limit order.",
        );
      }
      await fetchLiveUser();
    } catch (err: unknown) {
      setActionError(getApiErrorMessage(err, "Failed to close position."));
    } finally {
      setClosingMarketId(null);
    }
  };

  const handleCancelOrder = async (order: OpenOrder) => {
    setCancellingOrderId(order.orderId);
    try {
      await orderService.cancelOrder(order.orderId, order.marketId, order.side);
      await fetchLiveUser();
    } catch (e) {
      console.error("Failed to cancel order:", e);
    } finally {
      setCancellingOrderId(null);
    }
  };

  const summary = computePortfolioSummary({
    wallet,
    positions,
    openOrders,
    markets,
    activeMarket,
    markPrice,
  });

  if (!isAuthenticated) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-canvas p-6 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-panel border border-borderDark text-bid shadow-xl">
          <Wallet className="h-8 w-8" />
        </div>
        <h2 className="mt-4 text-xl font-bold text-white">
          Sign In to View Portfolio
        </h2>
        <p className="mt-1.5 max-w-md text-xs sm:text-sm text-slate-400">
          Launch an isolated 1-click demo wallet with $25,000 paper margin, or
          sign in to view your real-time collateral and positions.
        </p>
        {demoError && (
          <div className="mt-4 max-w-md rounded-lg border border-ask/25 bg-ask/10 px-3 py-2 text-xs text-rose-300">
            {demoError}
          </div>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => void loginAsDemo()}
            disabled={demoLoading}
            className="flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-xs font-bold text-black hover:bg-slate-200 transition disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            <span>
              {demoLoading
                ? "Creating Demo Wallet..."
                : "1-Click Demo ($25,000)"}
            </span>
          </button>
          <button
            type="button"
            onClick={openAuthModal}
            className="rounded-xl bg-surface px-5 py-2.5 text-xs font-semibold text-slate-200 hover:bg-surfaceHover hover:text-white transition"
          >
            Connect / Sign In
          </button>
        </div>
      </div>
    );
  }

  const isDemoAccount = Boolean(user?.username && isDemoUsername(user.username));

  return (
    <div className="flex flex-1 flex-col overflow-y-auto bg-canvas p-4 sm:p-6 lg:p-8 font-sans">
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-400" />
                <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">
                  Portfolio &amp; Margin Account
                </h1>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="rounded-md bg-surface px-2 py-0.5 text-xs font-mono text-slate-300">
                  {user?.username}
                </span>
                {isDemoAccount && (
                  <span className="rounded border border-bid/30 bg-bid/10 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-bid">
                    Demo
                  </span>
                )}
              </div>
            </div>
            <p className="mt-1 text-xs sm:text-sm text-slate-400">
              Cross-margin collateral allocation, risk utilization, and
              real-time position health.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="whitespace-nowrap flex items-center gap-1.5 rounded-lg border border-borderDark bg-panel px-3 py-2 text-xs font-bold text-slate-300 hover:border-slate-500 hover:text-white transition disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${
                  isRefreshing ? "animate-spin text-white" : ""
                }`}
              />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              onClick={onOpenDeposit}
              className="whitespace-nowrap flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-bold text-black hover:bg-slate-200 transition"
            >
              <ArrowDownLeft className="h-4 w-4" />
              <span>Deposit Collateral</span>
            </button>

            {onOpenWithdraw && (
              <button
                type="button"
                onClick={onOpenWithdraw}
                className="whitespace-nowrap flex items-center gap-1.5 rounded-lg border border-ask/30 bg-ask/10 px-4 py-2 text-xs font-bold text-ask hover:bg-ask hover:text-white transition"
              >
                <ArrowUpRight className="h-4 w-4" />
                <span>Withdraw / Off-Ramp</span>
              </button>
            )}
          </div>
        </div>

        {actionError && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/20 px-4 py-2.5 text-xs text-red-400 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="font-bold hover:text-white ml-2"
            >
              ✕
            </button>
          </div>
        )}

        <PortfolioSummaryCards
          summary={summary}
          positionsCount={positions.length}
        />

        <CollateralTable
          availableCollateral={summary.availableCollateral}
          positionMargin={summary.positionMargin}
          orderMargin={summary.orderMargin}
          totalLockedMargin={summary.totalLockedMargin}
          onOpenDeposit={onOpenDeposit}
          onOpenWithdraw={onOpenWithdraw}
        />

        <PortfolioPositionsTable
          positions={positions}
          markets={markets}
          activeMarketId={activeMarket?.id}
          liveMarkPrice={markPrice}
          closingMarketId={closingMarketId}
          onNavigateToLive={onNavigateToLive}
          onClosePosition={handleClosePosition}
        />

        <PortfolioOpenOrdersTable
          activeOpenOrders={summary.activeOpenOrders}
          orderMargin={summary.orderMargin}
          markets={markets}
          cancellingOrderId={cancellingOrderId}
          onCancelOrder={handleCancelOrder}
        />
      </div>
    </div>
  );
};
