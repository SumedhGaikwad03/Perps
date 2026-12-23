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

  // Sort asks ascending by price with Decimal, then reverse so best ask sits nearest spread
  const processedAsks = useMemo(() => {
    const raw = orderbook.asks || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) =>
      toDecimalOrZero(a[0]).comparedTo(toDecimalOrZero(b[0])),
    );
    const sliced = sorted.slice(0, 9);

    let dRunningTotal = new Decimal(0);
    const withTotals = sliced.map(([p, q]) => {
      dRunningTotal = dRunningTotal.plus(toDecimalOrZero(q));
      return { price: p, qty: q, total: dRunningTotal.toString() };
    });

    return withTotals.reverse();
  }, [orderbook.asks]);

  // Sort bids descending by price with Decimal so best bid sits nearest spread
  const processedBids = useMemo(() => {
    const raw = orderbook.bids || [];
    if (raw.length === 0) return [];

    const sorted = [...raw].sort((a, b) =>
      toDecimalOrZero(b[0]).comparedTo(toDecimalOrZero(a[0])),
    );
    const sliced = sorted.slice(0, 9);

    let dRunningTotal = new Decimal(0);
    return sliced.map(([p, q]) => {
      dRunningTotal = dRunningTotal.plus(toDecimalOrZero(q));
      return { price: p, qty: q, total: dRunningTotal.toString() };
    });
  }, [orderbook.bids]);

  // Compute max cumulative size for relative depth bar widths & bid/ask ratio
  const { dMaxTotal, bidRatio, askRatio } = useMemo(() => {
    const topAsk = processedAsks[0];
    const bottomBid = processedBids[processedBids.length - 1];
    const dMaxAsk = topAsk ? toDecimalOrZero(topAsk.total) : new Decimal(0);
    const dMaxBid = bottomBid
      ? toDecimalOrZero(bottomBid.total)
      : new Decimal(0);
    const dSum = dMaxAsk.plus(dMaxBid);
    const bPct = dSum.gt(0)
      ? dMaxBid.dividedBy(dSum).times(100).toNumber()
      : 50;
    return {
      dMaxTotal: Decimal.max(dMaxAsk, dMaxBid, new Decimal("0.001")),
      bidRatio: bPct,
      askRatio: 100 - bPct,
    };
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

  // Sanity-check lastTradedPrice against live markPrice before displaying
  const dMark = safeDecimal(markPrice) ?? new Decimal(0);
  const dRawLast = safeDecimal(orderbook.lastTradedPrice) ?? new Decimal(0);
  const isLastSane =
    dRawLast.gt(0) &&
    (dMark.isZero() || dRawLast.minus(dMark).abs().dividedBy(dMark).lte("0.25"));
  const displayLastPrice = (isLastSane ? dRawLast : dMark).toNumber();

  return (
    <div className="flex h-full flex-col bg-panel text-xs select-none">
      <div className="shrink-0 grid grid-cols-3 border-b border-borderDark px-3 py-1.5 text-[11px] font-medium text-slate-500">
        <span>Price (USDC)</span>
        <span className="text-right">Size</span>
        <span className="text-right">Total</span>
      </div>

      {/* Asks (Crimson) */}
      <div className="flex flex-1 min-h-[110px] flex-col justify-end overflow-hidden py-0.5">
        {processedAsks.length === 0 ? (
          <div className="flex h-24 items-center justify-center text-[11px] text-slate-600">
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
                title="Click to copy price to Order Entry"
                className="group relative grid w-full grid-cols-3 cursor-pointer px-3 py-[3px] text-left font-mono text-[11px] hover:bg-surface/80"
              >
                <span
                  className="absolute right-0 top-0 bottom-0 bg-ask-dim transition-[width] duration-75 ease-out pointer-events-none"
                  style={{ width: `${depthPct}%` }}
                />
                <span className="relative z-10 text-ask font-medium group-hover:underline">
                  {formatPrice(ask.price, activeMarket?.tickSize)}
                </span>
                <span className="relative z-10 text-right text-slate-200">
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
      <div className="shrink-0 flex items-center justify-between border-y border-borderDark bg-canvas/80 px-3 py-1.5 font-mono text-xs">
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold text-white">
            $
            {displayLastPrice.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
          {dMark.gt(0) && (
            <span className="text-[10px] text-slate-400">
              Mark $
              {dMark
                .toNumber()
                .toLocaleString(undefined, { maximumFractionDigits: 2 })}
            </span>
          )}
        </div>
        <div className="text-[10px] text-slate-400">
          Spread <span className="text-slate-200 font-semibold">${spread}</span>
        </div>
      </div>

      {/* Bids (Emerald) */}
      <div className="flex flex-1 min-h-[110px] flex-col overflow-hidden py-0.5">
        {processedBids.length === 0 ? (
          <div className="flex h-24 items-center justify-center text-[11px] text-slate-600">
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
                title="Click to copy price to Order Entry"
                className="group relative grid w-full grid-cols-3 cursor-pointer px-3 py-[3px] text-left font-mono text-[11px] hover:bg-surface/80"
              >
                <span
                  className="absolute right-0 top-0 bottom-0 bg-bid-dim transition-[width] duration-75 ease-out pointer-events-none"
                  style={{ width: `${depthPct}%` }}
                />
                <span className="relative z-10 text-bid font-medium group-hover:underline">
                  {formatPrice(bid.price, activeMarket?.tickSize)}
                </span>
                <span className="relative z-10 text-right text-slate-200">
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

      {/* Bid / Ask Depth Ratio Bar */}
      <div className="shrink-0 border-t border-borderDark bg-panel px-3 py-1.5">
        <div className="mb-1 flex items-center justify-between font-mono text-[10px] font-medium">
          <span className="text-bid">B {bidRatio.toFixed(0)}%</span>
          <span className="text-ask">{askRatio.toFixed(0)}% S</span>
        </div>
        <div className="flex h-1 w-full overflow-hidden rounded-full bg-surface gap-0.5">
          <div
            className="h-full bg-bid transition-[width] duration-150"
            style={{ width: `${bidRatio}%` }}
          />
          <div
            className="h-full bg-ask transition-[width] duration-150"
            style={{ width: `${askRatio}%` }}
          />
        </div>
      </div>
    </div>
  );
};
