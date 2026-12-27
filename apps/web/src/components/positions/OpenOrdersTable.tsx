import { safeDecimal } from "common/decimal";
import type React from "react";
import { useState } from "react";
import { orderService } from "../../services/api";
import { useMarketStore } from "../../stores/useMarketStore";
import { useUserStore } from "../../stores/useUserStore";
import type { OpenOrder } from "../../types";
import { formatQty } from "../../utils/format";
import { filterActiveOpenOrders } from "../../utils/marginMath";
import { matchesMarket } from "../../utils/orderSizing";

export const OpenOrdersTable: React.FC = () => {
  const { openOrders, fetchLiveUser } = useUserStore();
  const markets = useMarketStore((s) => s.markets);
  const activeMarket = useMarketStore((s) => s.activeMarket);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(
    null,
  );
  const [isCancellingAll, setIsCancellingAll] = useState(false);
  const [filterActiveMarket, setFilterActiveMarket] = useState(true);

  const activeOrders = filterActiveOpenOrders(openOrders);

  const displayedOrders = filterActiveMarket
    ? activeOrders.filter((order) => matchesMarket(order, activeMarket))
    : activeOrders;

  const handleCancel = async (order: OpenOrder) => {
    setCancellingOrderId(order.orderId);
    try {
      await orderService.cancelOrder(order.orderId, order.marketId, order.side);
    } catch (e) {
      console.error("Failed to cancel order:", e);
    } finally {
      // always refresh live state even on 404 so already-filled ghost orders disappear
      await fetchLiveUser();
      setCancellingOrderId(null);
    }
  };

  const handleCancelAll = async () => {
    if (displayedOrders.length === 0 || isCancellingAll) return;
    setIsCancellingAll(true);
    try {
      await Promise.allSettled(
        displayedOrders.map((order) =>
          orderService.cancelOrder(order.orderId, order.marketId, order.side),
        ),
      );
      await fetchLiveUser();
    } catch (e) {
      console.error("Failed to cancel all orders:", e);
    } finally {
      setIsCancellingAll(false);
    }
  };

  if (displayedOrders.length === 0) {
    return (
      <div className="flex h-32 flex-col items-center justify-center text-xs text-slate-500">
        <div>
          No open resting orders in{" "}
          <span className="font-semibold text-slate-300">
            {activeMarket?.symbol || "this market"}
          </span>
          .
        </div>
        {activeOrders.length > 0 && filterActiveMarket && (
          <button
            type="button"
            onClick={() => setFilterActiveMarket(false)}
            className="mt-2 rounded-lg bg-surface px-2.5 py-1 text-[11px] text-slate-200 hover:bg-surfaceHover hover:text-white transition border border-borderDark"
          >
            Show {activeOrders.length} open order(s) across all markets
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="w-full overflow-x-auto min-h-0">
      <div className="flex items-center justify-between px-3 py-1 bg-panel border-b border-borderDark text-[11px] text-slate-400">
        <div className="flex items-center gap-2">
          <span>Active Market:</span>
          <span className="font-bold text-white font-mono">
            {activeMarket?.symbol || "All"}
          </span>
          <span className="text-[10px] text-slate-500">
            ({displayedOrders.length} open order
            {displayedOrders.length === 1 ? "" : "s"})
          </span>
        </div>
        {activeOrders.length > displayedOrders.length ? (
          <button
            type="button"
            onClick={() => setFilterActiveMarket(false)}
            className="text-slate-200 hover:text-white hover:underline text-[10px]"
          >
            Show all markets ({activeOrders.length})
          </button>
        ) : !filterActiveMarket && activeOrders.length > 0 ? (
          <button
            type="button"
            onClick={() => setFilterActiveMarket(true)}
            className="text-slate-200 hover:text-white hover:underline text-[10px]"
          >
            Filter to {activeMarket?.symbol || "active market"}
          </button>
        ) : null}
      </div>
      <table className="w-full min-w-[760px] text-left font-mono text-xs">
        <thead>
          <tr className="border-b border-borderDark text-[10px] uppercase tracking-wider text-slate-400 sticky top-0 bg-panel z-10">
            <th className="py-2 px-3">Order ID</th>
            <th className="py-2 px-3">Market</th>
            <th className="py-2 px-3">Side</th>
            <th className="py-2 px-3">Price</th>
            <th className="py-2 px-3">Quantity</th>
            <th className="py-2 px-3">Filled</th>
            <th className="py-2 px-3">TIF</th>
            <th className="py-2 px-3">Status</th>
            <th className="py-2 px-3 text-right">
              {displayedOrders.length > 1 ? (
                <button
                  type="button"
                  disabled={isCancellingAll}
                  onClick={handleCancelAll}
                  className="rounded border border-ask/40 bg-ask/10 px-2 py-0.5 text-[10px] font-bold text-ask hover:bg-ask hover:text-white transition disabled:opacity-50"
                >
                  {isCancellingAll ? "Cancelling..." : "Cancel All"}
                </button>
              ) : (
                "Action"
              )}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-borderDark">
          {displayedOrders.map((order) => {
            const orderIdStr = String(order.orderId || "");
            const marketIdStr = String(order.marketId || "");
            const marketObj = markets.find((m) => m.id === marketIdStr);
            const symbol =
              marketObj?.symbol ||
              order.symbol ||
              (marketIdStr ? marketIdStr.slice(0, 8) : "—");
            const isBuy = order.side === "BID";
            const dPrice = safeDecimal(order.price);
            const isCancelling = cancellingOrderId === orderIdStr;

            return (
              <tr key={orderIdStr} className="hover:bg-surface/50">
                <td className="py-2 px-3 text-slate-400">
                  {orderIdStr ? `${orderIdStr.slice(0, 8)}...` : "—"}
                </td>
                <td className="py-2 px-3 font-bold text-white">{symbol}</td>
                <td className="py-2 px-3">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      isBuy ? "bg-bid/10 text-bid" : "bg-ask/10 text-ask"
                    }`}
                  >
                    {isBuy ? "BUY" : "SELL"}
                  </span>
                </td>
                <td className="py-2 px-3 text-slate-200">
                  {dPrice?.gt(0)
                    ? `$${dPrice.toNumber().toLocaleString()}`
                    : "MARKET"}
                </td>
                <td className="py-2 px-3 text-slate-300">
                  {formatQty(order.qty, marketObj?.stepSize)}
                </td>
                <td className="py-2 px-3 font-mono font-medium text-slate-200">
                  {formatQty(order.filledQty, marketObj?.stepSize)}
                </td>
                <td className="py-2 px-3">
                  <div className="flex items-center gap-1 font-mono text-[10px]">
                    <span className="rounded bg-surface px-1 py-0.5 text-slate-300 font-semibold">
                      {order.timeInForce || "GTC"}
                    </span>
                    {order.reduceOnly && (
                      <span
                        className="rounded bg-amber-500/10 px-1 py-0.5 text-amber-400 font-bold"
                        title="Reduce Only"
                      >
                        RO
                      </span>
                    )}
                  </div>
                </td>
                <td className="py-2 px-3">
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      order.status === "PARTIALLY_FILLED"
                        ? "bg-amber-500/15 text-amber-400"
                        : "bg-surface text-slate-200"
                    }`}
                  >
                    {order.status === "PARTIALLY_FILLED"
                      ? "PARTIAL"
                      : order.status || "OPEN"}
                  </span>
                </td>
                <td className="py-2 px-3 text-right">
                  <button
                    type="button"
                    disabled={isCancelling || isCancellingAll}
                    onClick={() => handleCancel(order)}
                    className="rounded border border-slate-600 bg-surface px-2 py-0.5 text-[11px] font-medium text-slate-300 transition hover:border-ask hover:bg-ask hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isCancelling ? "Cancelling..." : "Cancel"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
