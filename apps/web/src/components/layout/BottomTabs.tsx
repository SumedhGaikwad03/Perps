import type React from "react";
import { useState } from "react";
import { wsStoreSync } from "../../services/wsStoreSync";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";
import { useUserStore } from "../../stores/useUserStore";
import { computePortfolioSummary } from "../../utils/marginMath";
import { matchesMarket } from "../../utils/orderSizing";
import { OpenOrdersTable } from "../positions/OpenOrdersTable";
import { PositionsTable } from "../positions/PositionsTable";
import { TradeHistoryTable } from "../positions/TradeHistoryTable";

interface BottomTabsProps {
  onNavigateToPortfolio?: () => void;
}

export const BottomTabs: React.FC<BottomTabsProps> = ({
  onNavigateToPortfolio,
}) => {
  const [activeTab, setActiveTab] = useState<"positions" | "orders" | "trades">(
    "positions",
  );
  const {
    positions,
    openOrders,
    tradeHistory,
    fetchLiveUser,
    fetchTradeHistory,
  } = useUserStore();
  const { wallet, isAuthenticated } = useAuthStore();
  const markets = useMarketStore((s) => s.markets);
  const markPrice = useMarketStore((s) => s.markPrice);
  const activeMarket = useMarketStore((s) => s.activeMarket);

  // no polling loop needed since WS pushes USER_SNAPSHOT live from the engine
  const handleTabChange = async (tab: "positions" | "orders" | "trades") => {
    setActiveTab(tab);
    if (!isAuthenticated) return;

    if (tab === "trades") {
      await fetchTradeHistory();
    } else if (!wsStoreSync.isConnected()) {
      await fetchLiveUser();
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

  const activeMarketPositionsCount = positions.filter((pos) =>
    matchesMarket(pos, activeMarket),
  ).length;

  const activeMarketOrdersCount = summary.activeOpenOrders.filter((order) =>
    matchesMarket(order, activeMarket),
  ).length;

  const activeOpenOrdersCount = summary.activeOpenOrders.length;

  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="shrink-0 flex flex-col gap-2 sm:flex-row sm:h-10 sm:items-center sm:justify-between border-b border-borderDark px-3 py-2 sm:py-0">
        <div className="flex items-center gap-1 overflow-x-auto text-xs font-semibold">
          <button
            type="button"
            onClick={() => handleTabChange("positions")}
            className={`whitespace-nowrap flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
              activeTab === "positions"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-slate-200"
            }`}
          >
            <span>Positions</span>
            {activeMarketPositionsCount > 0 ? (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-bid/20 text-[10px] font-bold text-bid">
                {activeMarketPositionsCount}
              </span>
            ) : positions.length > 0 ? (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-white/[0.07] text-[10px] text-slate-300">
                {positions.length}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("orders")}
            className={`whitespace-nowrap flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
              activeTab === "orders"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-slate-200"
            }`}
          >
            <span>Open Orders</span>
            {activeMarketOrdersCount > 0 ? (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-white/[0.08] text-[10px] text-slate-200">
                {activeMarketOrdersCount}
              </span>
            ) : activeOpenOrdersCount > 0 ? (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-white/[0.06] text-[10px] text-slate-400">
                {activeOpenOrdersCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("trades")}
            className={`whitespace-nowrap flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
              activeTab === "trades"
                ? "bg-surface text-white"
                : "text-slate-400 hover:bg-surface/50 hover:text-slate-200"
            }`}
          >
            <span>Trade History</span>
            {tradeHistory.length > 0 && (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-white/[0.07] text-[10px] text-slate-300">
                {tradeHistory.length}
              </span>
            )}
          </button>
        </div>

        <div className="flex items-center justify-between sm:justify-end gap-2 sm:gap-3 border-t border-borderDark/60 pt-1.5 sm:border-t-0 sm:pt-0 font-mono text-[11px] text-slate-400 shrink-0">
          <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
            <div className="whitespace-nowrap">
              <span>Equity: </span>
              <b className="text-white">
                $
                {summary.totalEquity.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </b>
            </div>
            <div className="h-3 w-px bg-borderDark" />
            <div className="whitespace-nowrap">
              <span>Avail: </span>
              <b className="text-bid">
                $
                {summary.availableCollateral.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </b>
            </div>
          </div>
          <div className="hidden sm:block h-3 w-px bg-borderDark" />
          <button
            type="button"
            onClick={onNavigateToPortfolio}
            className="whitespace-nowrap shrink-0 font-sans text-slate-300 hover:text-white transition font-semibold flex items-center gap-1"
          >
            <span className="sm:hidden">Portfolio</span>
            <span className="hidden sm:inline">Portfolio &amp; Balances</span>
            <span>→</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto">
        {activeTab === "positions" && <PositionsTable />}
        {activeTab === "orders" && <OpenOrdersTable />}
        {activeTab === "trades" && <TradeHistoryTable />}
      </div>
    </div>
  );
};
