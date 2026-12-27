import { safeDecimal } from "common/decimal";
import { MAX_LEVERAGE } from "common/trading";
import { ArrowDownRight, ArrowUpRight, Sparkles } from "lucide-react";
import type React from "react";
import { useAuthStore } from "../../stores/useAuthStore";
import { snapToStep, snapToTick } from "../../utils/format";
import { OrderMarginSummary } from "./OrderMarginSummary";
import { useOrderForm } from "./useOrderForm";

const LEVERAGE_PRESETS = [1, 2, 5, 10, 20] as const;

interface OrderEntryProps {
  selectedPrice?: string | null;
}

export const OrderEntry: React.FC<OrderEntryProps> = ({ selectedPrice }) => {
  const {
    setSide,
    orderType,
    handleSelectOrderType,
    timeInForce,
    setTimeInForce,
    reduceOnly,
    handleToggleReduceOnly,
    price,
    setPrice,
    qty,
    setQty,
    leverage,
    setLeverage,
    loading,
    error,
    success,
    activeMarket,
    wallet,
    isAuthenticated,
    openAuthModal,
    activeMarketPosition,
    isLong,
    notional,
    initialMargin,
    estLiqPrice,
    isReduceDirectionInvalid,
    isReduceQtyExceeded,
    reduceDirectionError,
    isMarginExceeded,
    handleMidClick,
    handlePercentageSize,
    handleSubmit,
  } = useOrderForm(selectedPrice);
  const { demoLoading, demoError, loginAsDemo } = useAuthStore();

  const baseToken = activeMarket?.baseToken || "BTC";

  return (
    <div className="flex h-full flex-col bg-panel p-2 text-xs overflow-y-auto min-h-0">
      {/* Long / Short Tabs */}
      <div className="grid grid-cols-2 gap-1 rounded-xl border border-borderDark bg-canvas p-1 shrink-0">
        <button
          type="button"
          onClick={() => setSide("BID")}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-1 font-semibold transition ${
            isLong
              ? "border border-bid/30 bg-bid/15 text-bid"
              : "border border-transparent text-slate-400 hover:text-white"
          }`}
        >
          <ArrowUpRight className="h-3.5 w-3.5" />
          <span>Long / Buy</span>
        </button>

        <button
          type="button"
          onClick={() => setSide("ASK")}
          className={`flex items-center justify-center gap-1.5 rounded-lg py-1 font-semibold transition ${
            !isLong
              ? "border border-ask/30 bg-ask/15 text-ask"
              : "border border-transparent text-slate-400 hover:text-white"
          }`}
        >
          <ArrowDownRight className="h-3.5 w-3.5" />
          <span>Short / Sell</span>
        </button>
      </div>

      {/* Limit / Market Switch */}
      <div className="mt-1.5 grid grid-cols-2 gap-1 rounded-lg border border-borderDark bg-canvas p-0.5 shrink-0">
        <button
          type="button"
          onClick={() => handleSelectOrderType("LIMIT")}
          className={`rounded-md py-1 text-xs font-semibold transition ${
            orderType === "LIMIT"
              ? "bg-surface text-white"
              : "text-slate-400 hover:text-slate-200"
          }`}
        >
          Limit
        </button>
        <button
          type="button"
          onClick={() => handleSelectOrderType("MARKET")}
          className={`rounded-md py-1 text-xs font-semibold transition ${
            orderType === "MARKET"
              ? "bg-surface text-white"
              : "text-slate-400 hover:text-slate-200"
          }`}
        >
          Market
        </button>
      </div>

      {(error || demoError) && (
        <div className="mt-2 rounded-lg bg-ask/10 border border-ask/25 p-2 text-[11px] text-rose-300 shrink-0">
          {error || demoError}
        </div>
      )}

      {success && (
        <div className="mt-2 rounded-lg bg-bid/10 border border-bid/20 p-2 text-[11px] text-bid shrink-0">
          {success}
        </div>
      )}

      <form
        onSubmit={handleSubmit}
        className="mt-1.5 flex flex-col gap-1.5 min-h-0"
      >
        <div className="space-y-1.5">
          {orderType === "LIMIT" && (
            <div>
              <div className="flex justify-between text-[11px] text-slate-400">
                <label htmlFor="order-price-input">Order Price</label>
                <span className="font-mono text-slate-500">USDC</span>
              </div>
              <div className="relative mt-0.5">
                <input
                  id="order-price-input"
                  type="number"
                  step="any"
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  onBlur={() => {
                    if (safeDecimal(price)?.gt(0)) {
                      setPrice(snapToTick(price, activeMarket?.tickSize || "1"));
                    }
                  }}
                  placeholder="0.00"
                  className="w-full rounded-lg border border-borderDark bg-canvas py-1 pl-3 pr-12 font-mono font-medium text-white focus:border-slate-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleMidClick}
                  className="absolute right-1.5 top-1 rounded bg-surface px-1.5 py-0.5 text-[10px] text-slate-300 hover:text-white"
                >
                  Mid
                </button>
              </div>
            </div>
          )}

          <div>
            <div className="flex justify-between text-[11px] text-slate-400">
              <label htmlFor="order-qty-input">Order Size</label>
              <span className="font-mono text-slate-500">{baseToken}</span>
            </div>
            <div className="relative mt-0.5">
              <input
                id="order-qty-input"
                type="number"
                step="any"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                onBlur={() => {
                  if (safeDecimal(qty)?.gt(0)) {
                    setQty(snapToStep(qty, activeMarket?.stepSize || "0.001"));
                  }
                }}
                placeholder="1.0"
                className="w-full rounded-lg border border-borderDark bg-canvas py-1 pl-3 pr-14 font-mono font-medium text-white focus:border-slate-500 focus:outline-none"
              />
              <span className="absolute right-3 top-1 text-xs font-semibold text-slate-500">
                {baseToken}
              </span>
            </div>

            <div className="grid grid-cols-4 gap-1 mt-1 font-mono text-[10px]">
              {[0.25, 0.5, 0.75, 1.0].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => handlePercentageSize(pct)}
                  className="rounded-md bg-canvas border border-borderDark py-0.5 text-slate-400 hover:border-slate-500 hover:text-white transition"
                >
                  {reduceOnly && activeMarketPosition
                    ? pct === 1.0
                      ? "100%"
                      : `${pct * 100}%`
                    : pct === 1.0
                      ? "Max"
                      : `${pct * 100}%`}
                </button>
              ))}
            </div>
          </div>

          <div className={reduceOnly ? "opacity-45 pointer-events-none" : ""}>
            <div className="flex justify-between text-[11px] text-slate-400">
              <label htmlFor="order-leverage-slider">
                Leverage{" "}
                {reduceOnly && (
                  <span className="text-[10px] text-slate-500">
                    (N/A on Reduce Only)
                  </span>
                )}
              </label>
              <span className="font-mono font-bold text-white">
                {leverage}x
              </span>
            </div>
            <input
              id="order-leverage-slider"
              type="range"
              min="1"
              max={MAX_LEVERAGE}
              step="1"
              disabled={reduceOnly}
              value={leverage}
              onChange={(e) => setLeverage(e.target.value)}
              className="mt-1 h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-surface accent-white disabled:cursor-not-allowed"
            />
            <div className="mt-1 grid grid-cols-5 gap-1 font-mono text-[10px]">
              {LEVERAGE_PRESETS.filter((preset) => preset <= MAX_LEVERAGE).map(
                (preset) => (
                  <button
                    key={preset}
                    type="button"
                    disabled={reduceOnly}
                    onClick={() => setLeverage(String(preset))}
                    className={`rounded-md border py-0.5 transition ${
                      leverage === String(preset)
                        ? "border-white/15 bg-surface text-white font-semibold"
                        : "border-borderDark bg-canvas text-slate-400 hover:border-slate-500 hover:text-white"
                    }`}
                  >
                    {preset}x
                  </button>
                ),
              )}
            </div>
          </div>

          <div>
            <div className="flex justify-between text-[11px] text-slate-400 mb-0.5">
              <span>Time in Force</span>
              <span className="font-mono text-[10px] text-slate-300 font-semibold">
                {timeInForce}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-canvas p-0.5 border border-borderDark">
              {(["GTC", "IOC", "FOK"] as const).map((tif) => {
                const isBlocked = orderType === "MARKET" && tif === "GTC";
                return (
                  <button
                    key={tif}
                    type="button"
                    disabled={isBlocked}
                    title={
                      isBlocked ? "Market orders cannot use GTC" : undefined
                    }
                    onClick={() => {
                      if (!isBlocked) setTimeInForce(tif);
                    }}
                    className={`rounded-md py-0.5 text-center font-mono text-[11px] font-semibold transition ${
                      isBlocked
                        ? "opacity-35 cursor-not-allowed text-slate-600"
                        : timeInForce === tif
                          ? "bg-surface text-white"
                          : "text-slate-400 hover:text-white"
                    }`}
                  >
                    {tif}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="rounded-xl bg-canvas border border-borderDark px-2.5 py-1 space-y-1">
            <div className="flex items-center justify-between">
              <label
                htmlFor="reduce-only-checkbox"
                className="flex items-center gap-2 cursor-pointer select-none text-[11px] text-slate-200 hover:text-white transition"
              >
                <input
                  id="reduce-only-checkbox"
                  type="checkbox"
                  checked={reduceOnly}
                  onChange={(e) => handleToggleReduceOnly(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border border-borderDark bg-surface text-white accent-white focus:ring-0 cursor-pointer"
                />
                <span className="font-bold">Reduce Only</span>
              </label>

              <span
                className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                  reduceOnly
                    ? "bg-bid/10 text-bid border border-bid/20"
                    : "text-slate-500"
                }`}
              >
                {reduceOnly ? "No locked balance needed" : "Normal Order"}
              </span>
            </div>

            {reduceOnly && (
              <div className="text-[10px] text-slate-400 border-t border-borderDark pt-1.5 flex items-center justify-between">
                <span>Position to Close:</span>
                {activeMarketPosition ? (
                  <span className="font-mono font-bold text-white flex items-center gap-1.5">
                    <span
                      className={
                        activeMarketPosition.side === "LONG"
                          ? "text-bid"
                          : "text-ask"
                      }
                    >
                      {activeMarketPosition.side}
                    </span>
                    <span>
                      {activeMarketPosition.qty} {baseToken}
                    </span>
                  </span>
                ) : (
                  <span className="text-amber-400 font-mono">None (0.00)</span>
                )}
              </div>
            )}
          </div>

          <OrderMarginSummary
            notional={notional}
            initialMargin={initialMargin}
            estLiqPrice={estLiqPrice}
            availableBalance={wallet.amountAvail}
            reduceOnly={reduceOnly}
            isMarginExceeded={isMarginExceeded}
            isAuthenticated={isAuthenticated}
          />
        </div>

        {reduceOnly && (isReduceDirectionInvalid || isReduceQtyExceeded) && (
          <div className="mt-1 rounded bg-amber-500/10 border border-amber-500/20 px-2.5 py-1.5 text-[11px] text-amber-400">
            {reduceDirectionError}
          </div>
        )}

        <div className="mt-0.5 shrink-0">
          {!isAuthenticated ? (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => void loginAsDemo()}
                disabled={demoLoading}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-white py-1.5 text-xs font-bold text-black transition hover:bg-slate-200 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>
                  {demoLoading
                    ? "Creating Demo Wallet..."
                    : "1-Click Demo ($25,000)"}
                </span>
              </button>
              <button
                type="button"
                onClick={openAuthModal}
                className="w-full rounded-xl bg-surface py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-surfaceHover hover:text-white"
              >
                Sign In with Account
              </button>
            </div>
          ) : (
            <button
              type="submit"
              disabled={
                loading ||
                (reduceOnly
                  ? isReduceDirectionInvalid || isReduceQtyExceeded
                  : isMarginExceeded)
              }
              className={`w-full rounded-lg py-2.5 text-sm font-bold shadow-lg transition disabled:opacity-50 disabled:cursor-not-allowed ${
                reduceOnly && (isReduceDirectionInvalid || isReduceQtyExceeded)
                  ? "bg-slate-700 text-amber-300 border border-amber-500/30"
                  : isMarginExceeded
                    ? "bg-slate-700 text-slate-400 border border-slate-600"
                    : isLong
                      ? "bg-bid text-black shadow-bid/20 hover:bg-emerald-400"
                      : "bg-ask text-white shadow-ask/20 hover:bg-red-600"
              }`}
            >
              {loading
                ? "Submitting to Engine..."
                : reduceOnly
                  ? !activeMarketPosition
                    ? "No Position to Reduce"
                    : isReduceDirectionInvalid
                      ? activeMarketPosition.side === "SHORT"
                        ? "Switch to Long / Buy to Reduce Short"
                        : "Switch to Short / Sell to Reduce Long"
                      : activeMarketPosition.side === "SHORT"
                        ? `Reduce Short ${qty} ${baseToken}`
                        : `Reduce Long ${qty} ${baseToken}`
                  : isMarginExceeded
                    ? "Insufficient Available Margin"
                    : isLong
                      ? `Open Long ${qty} ${baseToken}`
                      : `Open Short ${qty} ${baseToken}`}
            </button>
          )}
        </div>
      </form>
    </div>
  );
};
