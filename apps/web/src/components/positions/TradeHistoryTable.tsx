import React, { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useUserStore } from "../../stores/useUserStore";
import { useMarketStore } from "../../stores/useMarketStore";
import { useAuthStore } from "../../stores/useAuthStore";

export const TradeHistoryTable: React.FC = () => {
  const { tradeHistory, isTradeHistoryLoading, fetchTradeHistory } = useUserStore();
  const activeMarket = useMarketStore((s) => s.activeMarket);
  const { isAuthenticated } = useAuthStore();
  const [filterActiveMarket, setFilterActiveMarket] = useState(true);

  if (!isAuthenticated) {
    return (
      <div className="flex h-32 items-center justify-center text-xs text-slate-500">
        Sign in to view your executed trade history.
      </div>
    );
  }

  // filter to the selected market by default so users see relevant fills first bro
  const displayedTrades = tradeHistory.filter((t) => {
    if (!filterActiveMarket || !activeMarket) return true;
    const marketIdStr = String(t.marketId || "");
    const tradeSymbol = (t.symbol || "").toUpperCase();
    const activeSymbol = (activeMarket.symbol || "").toUpperCase();
    return marketIdStr === activeMarket.id || tradeSymbol === activeSymbol;
  });

  if (isTradeHistoryLoading && tradeHistory.length === 0) {
    return (
      <div className="flex h-32 items-center justify-center text-xs text-slate-500">
        Loading trade history...
      </div>
    );
  }

  if (displayedTrades.length === 0) {
    return (
      <div className="flex h-32 flex-col items-center justify-center text-xs text-slate-500">
        <div>
          No executed trades yet in{" "}
          <span className="font-bold text-slate-300">{activeMarket?.symbol || "BTC_USDC"}</span>.
        </div>
        {tradeHistory.length > 0 && filterActiveMarket && (
          <button
            onClick={() => setFilterActiveMarket(false)}
            className="mt-2 rounded bg-surface px-2.5 py-1 text-[11px] text-accent hover:text-white transition border border-borderDark"
          >
            Show {tradeHistory.length} trade(s) across all markets
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="w-full overflow-x-auto min-h-0">
      <div className="flex items-center justify-between px-3 py-1 bg-panel border-b border-borderDark/60 text-[11px] text-slate-400">
        <div className="flex items-center gap-2">
          <span>Active Market:</span>
          <span className="font-bold text-white font-mono">{activeMarket?.symbol || "BTC_USDC"}</span>
          <span className="text-[10px] text-slate-500">
            ({displayedTrades.length} fill{displayedTrades.length === 1 ? "" : "s"})
          </span>
        </div>

        <div className="flex items-center gap-3">
          {tradeHistory.length > displayedTrades.length ? (
            <button
              onClick={() => setFilterActiveMarket(false)}
              className="text-accent hover:underline text-[10px]"
            >
              Show all markets ({tradeHistory.length})
            </button>
          ) : !filterActiveMarket && tradeHistory.length > 0 ? (
            <button
              onClick={() => setFilterActiveMarket(true)}
              className="text-accent hover:underline text-[10px]"
            >
              Filter to {activeMarket?.symbol || "BTC_USDC"}
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => fetchTradeHistory()}
            disabled={isTradeHistoryLoading}
            title="Refresh trade history"
            className="flex items-center gap-1 text-[10px] text-slate-300 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${isTradeHistoryLoading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      <table className="w-full min-w-[760px] text-left font-mono text-xs">
        <thead>
          <tr className="border-b border-borderDark text-[10px] uppercase tracking-wider text-slate-400 sticky top-0 bg-panel z-10">
            <th className="py-2 px-3">Time</th>
            <th className="py-2 px-3">Market</th>
            <th className="py-2 px-3">Side</th>
            <th className="py-2 px-3">Role</th>
            <th className="py-2 px-3">Type</th>
            <th className="py-2 px-3">Price</th>
            <th className="py-2 px-3">Qty</th>
            <th className="py-2 px-3">Notional</th>
            <th className="py-2 px-3 text-right">Fee</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-borderDark/50">
          {displayedTrades.map((trade) => {
            const isBuy = trade.side === "BID";
            const priceNum = parseFloat(trade.price || "0");
            const qtyNum = parseFloat(trade.qty || "0");
            const notional = priceNum * qtyNum;
            const feeNum = parseFloat(trade.fee || "0");
            const timeLabel = trade.createdAt
              ? new Date(trade.createdAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })
              : "-";

            return (
              <tr key={trade.id} className="hover:bg-surface/40 transition-colors">
                <td className="py-2.5 px-3 text-slate-400">{timeLabel}</td>
                <td className="py-2.5 px-3 font-bold text-white">{trade.symbol || "BTC_USDC"}</td>
                <td className="py-2.5 px-3">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      isBuy ? "bg-bid/20 text-bid" : "bg-ask/20 text-ask"
                    }`}
                  >
                    {isBuy ? "BUY / LONG" : "SELL / SHORT"}
                  </span>
                </td>
                <td className="py-2.5 px-3">
                  <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] text-slate-300">
                    {trade.role}
                  </span>
                </td>
                <td className="py-2.5 px-3 text-slate-300">{trade.orderType}</td>
                <td className="py-2.5 px-3 text-white">
                  ${priceNum.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                </td>
                <td className="py-2.5 px-3 text-slate-200">{trade.qty}</td>
                <td className="py-2.5 px-3 text-slate-200">
                  ${notional.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </td>
                <td className="py-2.5 px-3 text-right text-slate-400">
                  ${feeNum.toLocaleString(undefined, { minimumFractionDigits: 4, maximumFractionDigits: 4 })}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
