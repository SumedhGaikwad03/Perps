import { ArrowUpRight, Layers } from "lucide-react";
import type React from "react";
import type { Market, Position } from "../../types";
import { formatQty } from "../../utils/format";
import {
  calculatePositionMetrics,
  resolvePositionMarkPrice,
} from "../../utils/marginMath";

interface PortfolioPositionsTableProps {
  positions: Position[];
  markets: Market[];
  activeMarketId?: string;
  liveMarkPrice?: string;
  closingMarketId: string | null;
  onNavigateToLive: (symbol?: string) => void;
  onClosePosition: (pos: Position) => void;
}

export const PortfolioPositionsTable: React.FC<
  PortfolioPositionsTableProps
> = ({
  positions,
  markets,
  activeMarketId,
  liveMarkPrice,
  closingMarketId,
  onNavigateToLive,
  onClosePosition,
}) => {
  return (
    <div className="rounded-xl border border-borderDark bg-panel overflow-hidden shadow-sm">
      <div className="flex items-center justify-between px-4 py-3 border-b border-borderDark bg-surface/40">
        <div className="flex items-center gap-2">
          <Layers className="h-4 w-4 text-slate-300" />
          <h2 className="text-xs font-bold text-white uppercase tracking-wider">
            Active Open Positions ({positions.length})
          </h2>
        </div>
        <button
          type="button"
          onClick={() => onNavigateToLive()}
          className="text-xs text-slate-200 hover:text-white hover:underline font-bold"
        >
          Open New Trade →
        </button>
      </div>

      <div className="overflow-x-auto">
        {positions.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 font-sans">
            No open positions currently held.
          </div>
        ) : (
          <table className="w-full text-left font-mono text-xs">
            <thead>
              <tr className="border-b border-borderDark text-[11px] uppercase tracking-wider text-slate-400 bg-surface/20">
                <th className="py-2.5 px-4">Market</th>
                <th className="py-2.5 px-4">Side</th>
                <th className="py-2.5 px-4">Size</th>
                <th className="py-2.5 px-4">Entry Price</th>
                <th className="py-2.5 px-4">Mark Price</th>
                <th className="py-2.5 px-4">Liq Price</th>
                <th className="py-2.5 px-4">Margin</th>
                <th className="py-2.5 px-4">Unrealized PnL</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-borderDark">
              {positions.map((pos) => {
                const marketIdStr = String(pos.marketId || "");
                const marketObj = markets.find((m) => m.id === marketIdStr);
                const symbol = marketObj?.symbol || pos.symbol || "—";
                const isLong = pos.side === "LONG";

                const markToUse = resolvePositionMarkPrice(
                  pos,
                  markets,
                  activeMarketId,
                  liveMarkPrice,
                );
                const { entryNum, marginNum, pnl, roe, finalLiq } =
                  calculatePositionMetrics(pos, markToUse);
                const isPosProfitable = pnl >= 0;
                const isClosing = closingMarketId === pos.marketId;

                return (
                  <tr
                    key={marketIdStr || symbol}
                    className="hover:bg-surface/50"
                  >
                    <td className="py-3 px-4 font-bold text-white">
                      <button
                        type="button"
                        onClick={() => onNavigateToLive(symbol)}
                        className="hover:text-bid hover:underline flex items-center gap-1"
                      >
                        <span>{symbol}</span>
                        <ArrowUpRight className="h-3 w-3 text-slate-500" />
                      </button>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          isLong
                            ? "bg-bid/10 text-bid"
                            : "bg-ask/10 text-ask"
                        }`}
                      >
                        {pos.side} {pos.leverage}x
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-200">
                      {formatQty(pos.qty, marketObj?.stepSize)}
                    </td>
                    <td className="py-3 px-4 text-slate-300">
                      $
                      {entryNum.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                      })}
                    </td>
                    <td className="py-3 px-4 text-slate-300">
                      $
                      {markToUse.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                      })}
                    </td>
                    <td className="py-3 px-4 text-ask font-semibold">
                      $
                      {finalLiq.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                      })}
                    </td>
                    <td className="py-3 px-4 text-slate-300">
                      $
                      {marginNum.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                      })}
                    </td>
                    <td
                      className={`py-3 px-4 font-bold ${
                        isPosProfitable ? "text-bid" : "text-ask"
                      }`}
                    >
                      {isPosProfitable ? "+" : ""}${pnl.toFixed(2)} (
                      {isPosProfitable ? "+" : ""}
                      {roe.toFixed(2)}%)
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        disabled={isClosing}
                        onClick={() => onClosePosition(pos)}
                        className="rounded border border-ask/40 bg-ask/10 px-2.5 py-1 text-[11px] font-semibold text-ask hover:bg-ask hover:text-white transition disabled:opacity-50"
                      >
                        {isClosing ? "Closing..." : "Close"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
