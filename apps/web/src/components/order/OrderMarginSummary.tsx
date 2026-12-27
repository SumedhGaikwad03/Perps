import { toDecimalOrZero } from "common/decimal";
import type React from "react";

interface OrderMarginSummaryProps {
  notional: number;
  initialMargin: number;
  estLiqPrice: number;
  availableBalance: string;
  reduceOnly: boolean;
  isMarginExceeded: boolean;
  isAuthenticated?: boolean;
}

export const OrderMarginSummary: React.FC<OrderMarginSummaryProps> = ({
  notional,
  initialMargin,
  estLiqPrice,
  availableBalance,
  reduceOnly,
  isMarginExceeded,
  isAuthenticated = true,
}) => {
  const safeNotional = Number.isFinite(notional) ? notional : 0;
  const safeMargin = Number.isFinite(initialMargin) ? initialMargin : 0;
  const safeLiq = Number.isFinite(estLiqPrice) ? estLiqPrice : 0;
  const availNum = toDecimalOrZero(availableBalance).toNumber();

  return (
    <div className="rounded-xl bg-canvas/80 px-2.5 py-1.5 space-y-0.5 border border-borderDark font-mono text-[11px] shrink-0">
      <div className="flex justify-between text-slate-400">
        <span>Notional Value</span>
        <span className="text-white">
          $
          {safeNotional.toLocaleString(undefined, {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}
        </span>
      </div>

      <div className="flex justify-between text-slate-400">
        <span>Initial Margin</span>
        {reduceOnly ? (
          <span className="text-bid font-bold flex items-center gap-1">
            $0.00{" "}
            <span className="text-[10px] text-bid font-normal font-sans">
              (No locked balance needed)
            </span>
          </span>
        ) : (
          <span
            className={
              isAuthenticated && isMarginExceeded
                ? "text-ask font-bold"
                : "text-white"
            }
          >
            $
            {safeMargin.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
            {isAuthenticated && isMarginExceeded && " (Exceeds Avail)"}
          </span>
        )}
      </div>

      <div className="flex justify-between text-slate-400">
        <span>Est. Liq Price</span>
        {reduceOnly ? (
          <span className="text-slate-400 font-mono">
            — (Closing Position)
          </span>
        ) : (
          <span className="text-ask">
            $
            {safeLiq.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>
        )}
      </div>

      <div className="flex justify-between border-t border-borderDark pt-1 text-slate-400">
        <span>Available Margin</span>
        <span className="text-slate-200">
          {isAuthenticated
            ? `$${availNum.toLocaleString(undefined, {
                minimumFractionDigits: 2,
                maximumFractionDigits: 2,
              })}`
            : "—"}
        </span>
      </div>
    </div>
  );
};
