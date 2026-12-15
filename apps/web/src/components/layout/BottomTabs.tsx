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
      <div className="shrink-0 flex h-9 items-center justify-between border-b border-borderDark px-3">
        <div className="flex items-center gap-4 text-xs font-semibold">
          <button
            type="button"
            onClick={() => handleTabChange("positions")}
            className={`flex items-center gap-1.5 pb-2 pt-2 border-b-2 transition ${
              activeTab === "positions"
                ? "border-accent text-white"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            <span>Positions</span>
            {activeMarketPositionsCount > 0 ? (
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-accent text-[10px] text-white">
                {activeMarketPositionsCount}
              </span>
            ) : positions.length > 0 ? (
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-surface text-[10px] text-slate-400">
                {positions.length}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("orders")}
            className={`flex items-center gap-1.5 pb-2 pt-2 border-b-2 transition ${
              activeTab === "orders"
                ? "border-accent text-white"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            <span>Open Orders</span>
            {activeMarketOrdersCount > 0 ? (
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-surface text-[10px] text-slate-200">
                {activeMarketOrdersCount}
              </span>
            ) : activeOpenOrdersCount > 0 ? (
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-surface text-[10px] text-slate-400">
                {activeOpenOrdersCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={() => handleTabChange("trades")}
            className={`flex items-center gap-1.5 pb-2 pt-2 border-b-2 transition ${
              activeTab === "trades"
                ? "border-accent text-white"
                : "border-transparent text-slate-400 hover:text-slate-200"
            }`}
          >
            <span>Trade History</span>
            {tradeHistory.length > 0 && (
              <span className="flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-surface text-[10px] text-slate-300">
                {tradeHistory.length}
              </span>
            )}
          </button>
        </div>

        <div className="flex items-center gap-3 font-mono text-[11px] text-slate-400">
          <div>
            <span>Equity: </span>
            <b className="text-white">
              $
              {summary.totalEquity.toLocaleString(undefined, {
                minimumFractionDigits: 2,
              })}
            </b>
          </div>
          <div className="hidden sm:block h-3 w-px bg-borderDark" />
          <div className="hidden sm:block">
            <span>Avail: </span>
            <b className="text-emerald-400">
              $
              {summary.availableCollateral.toLocaleString(undefined, {
                minimumFractionDigits: 2,
              })}
            </b>
          </div>
          <div className="h-3 w-px bg-borderDark" />
          <button
            type="button"
            onClick={onNavigateToPortfolio}
            className="text-accent hover:underline font-bold flex items-center gap-1"
          >
            <span>Portfolio & Balances</span>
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
