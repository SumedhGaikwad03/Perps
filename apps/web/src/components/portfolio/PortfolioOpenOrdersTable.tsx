import { safeDecimal } from "common/decimal";
import { Clock } from "lucide-react";
import type React from "react";
import type { Market, OpenOrder } from "../../types";
import {
  formatQty,
  formatUsd,
  getTickDecimals,
} from "../../utils/format";
import { getOpenOrderLockedMargin } from "../../utils/marginMath";

interface PortfolioOpenOrdersTableProps {
  activeOpenOrders: OpenOrder[];
  orderMargin: number;
  markets: Market[];
  cancellingOrderId: string | null;
  onCancelOrder: (order: OpenOrder) => void;
}

export const PortfolioOpenOrdersTable: React.FC<
  PortfolioOpenOrdersTableProps
> = ({
  activeOpenOrders,
  orderMargin,
  markets,
  cancellingOrderId,
  onCancelOrder,
}) => {
  return (
    <div className="rounded-xl border border-borderDark bg-panel overflow-hidden shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-borderDark bg-surface/40">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-slate-300" />
          <h2 className="text-xs font-bold text-white uppercase tracking-wider">
            Resting Limit Orders &amp; Margin Locked ({activeOpenOrders.length})
          </h2>
        </div>
        {activeOpenOrders.length > 0 && (
          <span className="text-xs font-mono text-slate-400">
            Total Margin Held: {formatUsd(orderMargin, 2, 2)}
          </span>
        )}
      </div>

      <div className="overflow-x-auto">
        {activeOpenOrders.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 font-sans">
            No active resting limit orders.
          </div>
        ) : (
          <table className="w-full min-w-[680px] text-left font-mono text-xs">
            <thead>
              <tr className="border-b border-borderDark text-[11px] uppercase tracking-wider text-slate-400 bg-surface/20">
                <th className="py-2.5 px-4">Order ID</th>
                <th className="py-2.5 px-4">Market</th>
                <th className="py-2.5 px-4">Side</th>
                <th className="py-2.5 px-4">Price</th>
                <th className="py-2.5 px-4">Quantity</th>
                <th className="py-2.5 px-4">Filled</th>
                <th className="py-2.5 px-4">Locked Margin</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-borderDark">
              {activeOpenOrders.map((order) => {
                const orderIdStr = String(order.orderId || "");
                const marketIdStr = String(order.marketId || "");
                const marketObj = markets.find((m) => m.id === marketIdStr);
                const symbol = marketObj?.symbol || order.symbol || "—";
                const isBuy = order.side === "BID";
                const dPrice = safeDecimal(order.price);
                const heldMargin = getOpenOrderLockedMargin(order);
                const isCancelling = cancellingOrderId === orderIdStr;

                return (
                  <tr key={orderIdStr} className="hover:bg-surface/50">
                    <td className="py-3 px-4 text-slate-400">
                      {orderIdStr ? `${orderIdStr.slice(0, 8)}...` : "—"}
                    </td>
                    <td className="py-3 px-4 font-bold text-white">{symbol}</td>
                    <td className="py-3 px-4">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          isBuy
                            ? "bg-bid/10 text-bid"
                            : "bg-ask/10 text-ask"
                        }`}
                      >
                        {isBuy ? "BUY" : "SELL"}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-200 whitespace-nowrap">
                      {dPrice?.gt(0)
                        ? formatUsd(
                            dPrice.toNumber(),
                            getTickDecimals(marketObj?.tickSize),
                            getTickDecimals(marketObj?.tickSize),
                          )
                        : "MARKET"}
                    </td>
                    <td className="py-3 px-4 text-slate-300">
                      {formatQty(order.qty, marketObj?.stepSize)}
                    </td>
                    <td className="py-3 px-4 text-slate-400">
                      {formatQty(order.filledQty, marketObj?.stepSize)}
                    </td>
                    <td className="py-3 px-4 text-slate-300 font-semibold">
                      $
                      {heldMargin.toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                      {order.reduceOnly && " (RO)"}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <button
                        type="button"
                        disabled={isCancelling}
                        onClick={() => onCancelOrder(order)}
                        className="rounded border border-slate-600 bg-surface px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:border-ask hover:bg-ask hover:text-white transition disabled:opacity-50"
                      >
                        {isCancelling ? "Cancelling..." : "Cancel"}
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
