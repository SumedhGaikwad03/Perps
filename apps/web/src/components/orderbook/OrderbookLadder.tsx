import React, { useMemo } from "react";
import { useMarketStore } from "../../stores/useMarketStore";
import { formatQty, formatPrice } from "../../utils/format";

interface OrderbookLadderProps {
  onSelectPrice?: (price: string) => void;
}

export const OrderbookLadder: React.FC<OrderbookLadderProps> = ({ onSelectPrice }) => {
  // we extract only what this ladder needs so other state updates dont trigger re-render 
  const orderbook = useMarketStore((s) => s.orderbook);
  const markPrice = useMarketStore((s) => s.markPrice);
  const activeMarket = useMarketStore((s) => s.activeMarket);

  // process and sort asks ascending by price , reverse so highest is top and best ask is closest to spread 
  const processedAsks = useMemo(() => {
    const raw = orderbook.asks || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]));
    const sliced = sorted.slice(0, 8);

    let runningTotal = 0;
    const withTotals = sliced.map(([p, q]) => {
      const numQ = parseFloat(q || "0");
      runningTotal += numQ;
      return { price: p, qty: q, total: runningTotal.toFixed(3) };
    });

    return withTotals.reverse();
  }, [orderbook.asks]);

  // process and sort bids descending by price , best bid closest to spread 
  const processedBids = useMemo(() => {
    const raw = orderbook.bids || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) => parseFloat(b[0]) - parseFloat(a[0]));
    const sliced = sorted.slice(0, 8);

    let runningTotal = 0;
    return sliced.map(([p, q]) => {
      const numQ = parseFloat(q || "0");
      runningTotal += numQ;
      return { price: p, qty: q, total: runningTotal.toFixed(3) };
    });
  }, [orderbook.bids]);

  // compute maximum depth total for scaling the background visual bar 
  const maxTotal = useMemo(() => {
    const maxAsk = processedAsks.length > 0 ? parseFloat(processedAsks[0]?.total || "1") : 1;
    const maxBid =
      processedBids.length > 0
        ? parseFloat(processedBids[processedBids.length - 1]?.total || "1")
        : 1;
    return Math.max(maxAsk, maxBid, 0.001);
  }, [processedAsks, processedBids]);

  // calculate the spread between best ask and best bid 
  const bestAsk = processedAsks.length > 0 ? parseFloat(processedAsks[processedAsks.length - 1]!.price) : null;
  const bestBid = processedBids.length > 0 ? parseFloat(processedBids[0]!.price) : null;
  const spread = bestAsk && bestBid && bestAsk >= bestBid ? (bestAsk - bestBid).toFixed(2) : "0.00";

  // check if last price is sane compared to mark price so we dont show 150 for btc bro
  const markNum = parseFloat(markPrice || "0");
  const rawLast = orderbook.lastTradedPrice ? parseFloat(orderbook.lastTradedPrice) : 0;
  const isLastSane = rawLast > 0 && (markNum === 0 || Math.abs(rawLast - markNum) / markNum <= 0.25);
  const displayLastPrice = isLastSane ? rawLast : markNum;

  return (
    <div className="flex h-full flex-col bg-panel text-xs select-none">
      {/* Header */}
      <div className="shrink-0 flex h-8 items-center justify-between border-b border-borderDark px-3 font-semibold text-slate-400">
        <span>Order Book (L2)</span>
        <span className="text-[10px] text-slate-500 font-mono">Real-time</span>
      </div>

      {/* Column Headers */}
      <div className="shrink-0 grid grid-cols-3 px-3 py-1 text-[10px] font-semibold text-slate-500">
        <span>Price (USDC)</span>
        <span className="text-right">Size</span>
        <span className="text-right">Total</span>
      </div>

      {/* Asks (Red) */}
      <div className="flex flex-1 min-h-[140px] flex-col justify-end overflow-hidden">
        {processedAsks.length === 0 ? (
          <div className="flex h-20 items-center justify-center text-[11px] text-slate-600">
            No resting asks
          </div>
        ) : (
          processedAsks.map((ask, idx) => {
            const depthPct = Math.min(100, (parseFloat(ask.total) / maxTotal) * 100);
            return (
              <div
                key={`ask-row-${idx}`}
                onClick={() => onSelectPrice && onSelectPrice(ask.price)}
                className="group relative grid grid-cols-3 cursor-pointer px-3 py-0.5 font-mono text-[11px] hover:bg-surface"
              >
                {/* Visual Depth Bar Fill */}
                <div
                  className="absolute right-0 top-0 bottom-0 bg-ask-dim transition-[width] duration-75 ease-out pointer-events-none"
                  style={{ width: `${depthPct}%` }}
                />
                <span className="relative z-10 text-ask font-medium">
                  {formatPrice(ask.price, activeMarket?.tickSize)}
                </span>
                <span className="relative z-10 text-right text-slate-300">
                  {formatQty(ask.qty, activeMarket?.stepSize)}
                </span>
                <span className="relative z-10 text-right text-slate-400">
                  {formatQty(ask.total, activeMarket?.stepSize)}
                </span>
              </div>
            );
          })
        )}
      </div>

      {/* Mid-Market Spread Banner */}
      <div className="shrink-0 flex items-center justify-between border-y border-borderDark bg-canvas px-3 py-1 font-mono text-xs">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold text-white">
            ${displayLastPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </span>
          <span className="text-[10px] text-slate-500">Last</span>
        </div>
        <div className="text-[10px] text-slate-400">
          Spread: <span className="text-white">${spread}</span>
        </div>
      </div>

      {/* Bids (Green) */}
      <div className="flex flex-1 min-h-[140px] flex-col overflow-hidden">
        {processedBids.length === 0 ? (
          <div className="flex h-20 items-center justify-center text-[11px] text-slate-600">
            No resting bids
          </div>
        ) : (
          processedBids.map((bid, idx) => {
            const depthPct = Math.min(100, (parseFloat(bid.total) / maxTotal) * 100);
            return (
              <div
                key={`bid-row-${idx}`}
                onClick={() => onSelectPrice && onSelectPrice(bid.price)}
                className="group relative grid grid-cols-3 cursor-pointer px-3 py-0.5 font-mono text-[11px] hover:bg-surface"
              >
                {/* Visual Depth Bar Fill */}
                <div
                  className="absolute right-0 top-0 bottom-0 bg-bid-dim transition-[width] duration-75 ease-out pointer-events-none"
                  style={{ width: `${depthPct}%` }}
                />
                <span className="relative z-10 text-bid font-medium">
                  {formatPrice(bid.price, activeMarket?.tickSize)}
                </span>
                <span className="relative z-10 text-right text-slate-300">
                  {formatQty(bid.qty, activeMarket?.stepSize)}
                </span>
                <span className="relative z-10 text-right text-slate-400">
                  {formatQty(bid.total, activeMarket?.stepSize)}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
