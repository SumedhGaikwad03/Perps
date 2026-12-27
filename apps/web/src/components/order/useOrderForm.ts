import { Decimal, safeDecimal, toDecimalOrZero } from "common/decimal";
import { MAX_LEVERAGE } from "common/trading";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { getApiErrorMessage, orderService } from "../../services/api";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";
import { useUserStore } from "../../stores/useUserStore";
import {
  formatQty,
  normalizeDecimal,
  snapToStep,
  snapToTick,
} from "../../utils/format";
import { estimateLiquidationPrice } from "../../utils/marginMath";
import {
  calculatePercentageOrderQty,
  findActiveMarketPosition,
  getReduceOnlyValidationState,
} from "../../utils/orderSizing";

export function useOrderForm(selectedPrice?: string | null) {
  const [side, setSide] = useState<"BID" | "ASK">("BID");
  const [orderType, setOrderType] = useState<"LIMIT" | "MARKET">("LIMIT");
  const [timeInForce, setTimeInForce] = useState<"GTC" | "IOC" | "FOK">("GTC");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [price, setPrice] = useState("");
  const [qty, setQty] = useState("1");
  const [leverage, setLeverage] = useState("5");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const activeMarket = useMarketStore((s) => s.activeMarket);
  const markPrice = useMarketStore((s) => s.markPrice);
  const { isAuthenticated, wallet, openAuthModal } = useAuthStore();
  const { positions, fetchLiveUser, fetchTradeHistory } = useUserStore();

  const activeMarketPosition = findActiveMarketPosition(positions, activeMarket);
  const initializedMarketId = useRef<string | null>(null);
  const lastLimitTifRef = useRef<"GTC" | "IOC" | "FOK">("GTC");
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (successTimerRef.current) {
        clearTimeout(successTimerRef.current);
      }
    };
  }, []);

  // prefill snapped price when user clicks a row in the orderbook
  useEffect(() => {
    if (selectedPrice && activeMarket?.tickSize) {
      setPrice(snapToTick(selectedPrice, activeMarket.tickSize));
    } else if (selectedPrice) {
      setPrice(selectedPrice);
    }
  }, [selectedPrice, activeMarket?.tickSize]);

  // default price to snapped markPrice once per market without clobbering user input
  useEffect(() => {
    if (!activeMarket?.id) return;
    if (initializedMarketId.current === activeMarket.id) return;

    const basePrice =
      markPrice || activeMarket.markPrice || activeMarket.lastTradedPrice;
    if (safeDecimal(basePrice)?.gt(0) && basePrice) {
      initializedMarketId.current = activeMarket.id;
      const tick = activeMarket.tickSize || "1";
      setPrice(snapToTick(basePrice, tick));
    }
  }, [
    activeMarket?.id,
    markPrice,
    activeMarket?.tickSize,
    activeMarket?.markPrice,
    activeMarket?.lastTradedPrice,
  ]);

  const handleMidClick = () => {
    const ob = useMarketStore.getState().orderbook;
    let midVal =
      markPrice ||
      activeMarket?.markPrice ||
      activeMarket?.lastTradedPrice ||
      "0";
    const bestBid = ob.bids?.[0]?.[0];
    const bestAsk = ob.asks?.[0]?.[0];
    const dBestBid = safeDecimal(bestBid);
    const dBestAsk = safeDecimal(bestAsk);
    if (dBestBid && dBestAsk) {
      midVal = dBestBid.plus(dBestAsk).dividedBy(2).toString();
    }
    const tick = activeMarket?.tickSize || "1";
    if (safeDecimal(midVal)?.gt(0)) {
      setPrice(snapToTick(midVal, tick));
    }
  };

  const dLiveMark = safeDecimal(markPrice);
  const dMarketLast = safeDecimal(
    activeMarket?.lastTradedPrice || activeMarket?.markPrice,
  );
  const dFallbackPrice = dLiveMark?.gt(0)
    ? dLiveMark
    : dMarketLast?.gt(0)
      ? dMarketLast
      : new Decimal(0);

  const dInputPrice = safeDecimal(price);
  const dEffectivePrice =
    orderType === "LIMIT" && dInputPrice?.gt(0) ? dInputPrice : dFallbackPrice;

  const dQty = safeDecimal(qty) ?? new Decimal(0);
  const dRawLev = safeDecimal(leverage);
  const dLev = dRawLev?.gt(0)
    ? Decimal.min(dRawLev, MAX_LEVERAGE)
    : new Decimal(1);

  const dNotional = dEffectivePrice.times(dQty);
  const dInitialMargin = reduceOnly
    ? new Decimal(0)
    : dNotional.dividedBy(dLev);

  const effectivePrice = dEffectivePrice.toNumber();
  const numericQty = dQty.toNumber();
  const numericLev = dLev.toNumber();
  const notional = dNotional.toNumber();
  const initialMargin = dInitialMargin.toNumber();

  const estLiqPrice = estimateLiquidationPrice(
    side === "BID" ? "LONG" : "SHORT",
    effectivePrice,
    numericLev,
  );

  const handlePercentageSize = (pct: number) => {
    const nextQty = calculatePercentageOrderQty({
      pct,
      stepSize: activeMarket?.stepSize,
      reduceOnly,
      activeMarketPosition,
      availableBalance: wallet.amountAvail,
      leverage,
      effectivePrice,
    });
    if (nextQty !== null) {
      setQty(nextQty);
    }
  };

  const handleToggleReduceOnly = (checked: boolean) => {
    setReduceOnly(checked);
    if (checked && activeMarketPosition) {
      setSide(activeMarketPosition.side === "SHORT" ? "BID" : "ASK");
      setQty(formatQty(activeMarketPosition.qty, activeMarket?.stepSize));
    }
  };

  const handleSelectOrderType = (nextType: "LIMIT" | "MARKET") => {
    if (nextType === "MARKET") {
      if (orderType === "LIMIT") {
        lastLimitTifRef.current = timeInForce;
      }
      setOrderType("MARKET");
      // market orders cannot rest on the book as GTC, so switch to IOC automatically
      if (timeInForce === "GTC") {
        setTimeInForce("IOC");
      }
    } else {
      setOrderType("LIMIT");
      setTimeInForce(lastLimitTifRef.current);
    }
  };

  const isLong = side === "BID";
  const { isReduceDirectionInvalid, isReduceQtyExceeded, reduceDirectionError } =
    getReduceOnlyValidationState({
      reduceOnly,
      side,
      numericQty,
      activeMarketPosition,
      marketSymbol: activeMarket?.symbol,
    });

  const dAvail = toDecimalOrZero(wallet.amountAvail);
  const isMarginExceeded =
    isAuthenticated && !reduceOnly && dInitialMargin.gt(dAvail);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      openAuthModal();
      return;
    }
    if (!activeMarket) {
      setError("No active market selected.");
      return;
    }
    if (!dQty.gt(0)) {
      setError("Quantity must be greater than 0.");
      return;
    }
    if (!dRawLev || dRawLev.lte(0) || dRawLev.gt(MAX_LEVERAGE)) {
      setError(`Leverage must be between 1x and ${MAX_LEVERAGE}x.`);
      return;
    }
    if (orderType === "LIMIT" && !dInputPrice?.gt(0)) {
      setError("Price must be greater than 0 for Limit orders.");
      return;
    }
    if (reduceOnly && (isReduceDirectionInvalid || isReduceQtyExceeded)) {
      setError(
        reduceDirectionError ||
          "Cannot place reduce-only order: invalid direction or size.",
      );
      return;
    }

    if (isMarginExceeded) {
      const availBal = dAvail.toNumber();
      setError(
        `Insufficient available margin ($${availBal.toLocaleString(undefined, { maximumFractionDigits: 2 })} available, $${initialMargin.toLocaleString(undefined, { maximumFractionDigits: 2 })} required). Deposit funds or reduce order size.`,
      );
      return;
    }

    setLoading(true);
    setError(null);
    setSuccess(null);
    if (successTimerRef.current) {
      clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }

    const finalPrice =
      orderType === "LIMIT"
        ? snapToTick(normalizeDecimal(price.trim()), activeMarket.tickSize || "1")
        : undefined;
    const finalQty = snapToStep(
      normalizeDecimal(qty.trim()),
      activeMarket.stepSize || "0.001",
    );

    try {
      const res = await orderService.placeOrder({
        marketId: activeMarket.id,
        side,
        orderType,
        price: finalPrice,
        qty: finalQty,
        leverage,
        timeInForce,
        reduceOnly,
      });

      if (
        res.result?.status === "CANCELLED" &&
        (!res.result?.fills || res.result.fills.length === 0)
      ) {
        setError(
          "Market order cancelled: No resting orders in orderbook to match against. Place a Limit order first.",
        );
      } else {
        setSuccess(
          `Order submitted: ${res.orderId?.slice(0, 8)}... (${res.result?.status})`,
        );
        successTimerRef.current = setTimeout(() => {
          successTimerRef.current = null;
          setSuccess(null);
        }, 3000);
      }

      await fetchLiveUser();
      if ((res.result?.fills?.length ?? 0) > 0) {
        void fetchTradeHistory();
      }
    } catch (err: unknown) {
      setError(
        getApiErrorMessage(err, "Failed to place order. Check margin requirements."),
      );
    } finally {
      setLoading(false);
    }
  };

  return {
    side,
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
  };
}
