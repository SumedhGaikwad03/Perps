import { Decimal, safeDecimal, toDecimalOrZero } from "common";
import type React from "react";
import { useMemo } from "react";
import { useMarketStore } from "../../stores/useMarketStore";
import { formatPrice, formatQty } from "../../utils/format";

interface OrderbookLadderProps {
  onSelectPrice?: (price: string) => void;
}

export const OrderbookLadder: React.FC<OrderbookLadderProps> = ({
  onSelectPrice,
}) => {
  const orderbook = useMarketStore((s) => s.orderbook);
  const markPrice = useMarketStore((s) => s.markPrice);
  const activeMarket = useMarketStore((s) => s.activeMarket);

  // sort asks ascending by price with Decimal, then reverse so best ask sits nearest spread
  const processedAsks = useMemo(() => {
    const raw = orderbook.asks || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) =>
      toDecimalOrZero(a[0]).comparedTo(toDecimalOrZero(b[0])),
    );
    const sliced = sorted.slice(0, 8);

    let dRunningTotal = new Decimal(0);
    const withTotals = sliced.map(([p, q]) => {
      dRunningTotal = dRunningTotal.plus(toDecimalOrZero(q));
      return { price: p, qty: q, total: dRunningTotal.toString() };
    });

    return withTotals.reverse();
  }, [orderbook.asks]);

  // sort bids descending by price with Decimal so best bid sits nearest spread
  const processedBids = useMemo(() => {
    const raw = orderbook.bids || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) =>
      toDecimalOrZero(b[0]).comparedTo(toDecimalOrZero(a[0])),
    );
    const sliced = sorted.slice(0, 8);

    let dRunningTotal = new Decimal(0);
    return sliced.map(([p, q]) => {
      dRunningTotal = dRunningTotal.plus(toDecimalOrZero(q));
      return { price: p, qty: q, total: dRunningTotal.toString() };
    });
  }, [orderbook.bids]);

  // compute max cumulative size for relative depth bar widths
  const dMaxTotal = useMemo(() => {
    const topAsk = processedAsks[0];
    const bottomBid = processedBids[processedBids.length - 1];
    const dMaxAsk = topAsk ? toDecimalOrZero(topAsk.total) : new Decimal(0);
    const dMaxBid = bottomBid
      ? toDecimalOrZero(bottomBid.total)
      : new Decimal(0);
    return Decimal.max(dMaxAsk, dMaxBid, new Decimal("0.001"));
  }, [processedAsks, processedBids]);

  const bestAskRow = processedAsks[processedAsks.length - 1];
  const bestBidRow = processedBids[0];
  const dBestAsk = bestAskRow ? safeDecimal(bestAskRow.price) : null;
  const dBestBid = bestBidRow ? safeDecimal(bestBidRow.price) : null;

  const spread =
    dBestAsk && dBestBid && dBestAsk.gte(dBestBid)
      ? formatPrice(
          dBestAsk.minus(dBestBid).toString(),
          activeMarket?.tickSize,
        )
      : "0.00";

  // sanity-check lastTradedPrice against live markPrice before displaying
  const dMark = safeDecimal(markPrice) ?? new Decimal(0);
  const dRawLast = safeDecimal(orderbook.lastTradedPrice) ?? new Decimal(0);
  const isLastSane =
    dRawLast.gt(0) &&
    (dMark.isZero() || dRawLast.minus(dMark).abs().dividedBy(dMark).lte("0.25"));
  const displayLastPrice = (isLastSane ? dRawLast : dMark).toNumber();

  return (
    <div className="flex h-full flex-col bg-panel text-xs select-none">
      <div className="shrink-0 flex h-8 items-center justify-between border-b border-borderDark px-3 font-semibold text-slate-400">
        <span>Order Book (L2)</span>
        <span className="text-[10px] text-slate-500 font-mono">Real-time</span>
      </div>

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
          processedAsks.map((ask) => {
            const depthPct = Math.min(
              100,
              toDecimalOrZero(ask.total).dividedBy(dMaxTotal).times(100).toNumber(),
            );
            return (
              <button
                type="button"
                key={`ask-${ask.price}`}
                onClick={() => onSelectPrice?.(ask.price)}
                className="group relative grid w-full grid-cols-3 cursor-pointer px-3 py-0.5 text-left font-mono text-[11px] hover:bg-surface"
              >
                <span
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
              </button>
            );
          })
        )}
      </div>

      {/* Mid-Market Spread Banner */}
      <div className="shrink-0 flex items-center justify-between border-y border-borderDark bg-canvas px-3 py-1 font-mono text-xs">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold text-white">
            $
            {displayLastPrice.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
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
          processedBids.map((bid) => {
            const depthPct = Math.min(
              100,
              toDecimalOrZero(bid.total).dividedBy(dMaxTotal).times(100).toNumber(),
            );
            return (
              <button
                type="button"
                key={`bid-${bid.price}`}
                onClick={() => onSelectPrice?.(bid.price)}
                className="group relative grid w-full grid-cols-3 cursor-pointer px-3 py-0.5 text-left font-mono text-[11px] hover:bg-surface"
              >
                <span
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
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
