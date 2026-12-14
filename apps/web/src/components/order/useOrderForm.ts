import { useEffect, useRef, useState } from "react";
import Decimal from "decimal.js";
import { orderService } from "../../services/api";
import { useAuthStore } from "../../stores/useAuthStore";
import { useMarketStore } from "../../stores/useMarketStore";
import { useUserStore } from "../../stores/useUserStore";
import { normalizeDecimal, snapToTick } from "../../utils/format";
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
  const { positions, fetchLiveUser } = useUserStore();

  const activeMarketPosition = findActiveMarketPosition(positions, activeMarket);
  const initializedMarketId = useRef<string | null>(null);

  // If user clicks a row in the orderbook, prefill snapped price.
  useEffect(() => {
    if (selectedPrice && activeMarket?.tickSize) {
      setPrice(snapToTick(selectedPrice, activeMarket.tickSize));
    } else if (selectedPrice) {
      setPrice(selectedPrice);
    }
  }, [selectedPrice, activeMarket?.tickSize]);

  // Default price to snapped markPrice once per market so typing a custom limit price isn't overwritten.
  useEffect(() => {
    if (!activeMarket?.id) return;
    if (initializedMarketId.current === activeMarket.id) return;

    const basePrice =
      markPrice || activeMarket.markPrice || activeMarket.lastTradedPrice;
    if (basePrice && parseFloat(basePrice) > 0) {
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
      markPrice || activeMarket?.markPrice || activeMarket?.lastTradedPrice || "89000";
    const bestBid = ob.bids?.[0]?.[0];
    const bestAsk = ob.asks?.[0]?.[0];
    if (bestBid && bestAsk) {
      try {
        const dMid = new Decimal(bestBid).plus(bestAsk).dividedBy(2);
        midVal = dMid.toString();
      } catch (err) {
        console.warn("[OrderEntry] Invalid orderbook mid price:", {
          bestBid,
          bestAsk,
          err,
        });
      }
    }
    const tick = activeMarket?.tickSize || "1";
    setPrice(snapToTick(midVal, tick));
  };

  const currentMarkNum = parseFloat(markPrice || "0");
  const marketLastPrice = parseFloat(
    activeMarket?.lastTradedPrice || activeMarket?.markPrice || "0",
  );
  const fallbackMarketPrice =
    currentMarkNum > 0
      ? currentMarkNum
      : marketLastPrice > 0
      ? marketLastPrice
      : 89000;
  const effectivePrice =
    orderType === "LIMIT"
      ? parseFloat(price || "0") > 0
        ? parseFloat(price)
        : fallbackMarketPrice
      : fallbackMarketPrice;

  const numericQty = parseFloat(qty || "0");
  const numericLev = parseFloat(leverage || "1");
  const notional = effectivePrice * numericQty;
  const initialMargin = reduceOnly
    ? 0
    : numericLev > 0
    ? notional / numericLev
    : 0;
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
      const step = parseFloat(activeMarket?.stepSize || "0.001");
      const decimals =
        step < 1 ? (step.toString().split(".")[1] || "").length : 0;
      setQty(parseFloat(activeMarketPosition.qty).toFixed(decimals));
    }
  };

  const handleSelectOrderType = (nextType: "LIMIT" | "MARKET") => {
    setOrderType(nextType);
    // Market orders cannot rest on the book as GTC, so switch to IOC automatically.
    if (nextType === "MARKET" && timeInForce === "GTC") {
      setTimeInForce("IOC");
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
  const isMarginExceeded =
    !reduceOnly && initialMargin > parseFloat(wallet.amountAvail || "0");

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
    if (numericQty <= 0) {
      setError("Quantity must be greater than 0.");
      return;
    }
    if (orderType === "LIMIT" && parseFloat(price || "0") <= 0) {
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

    const availBal = parseFloat(wallet.amountAvail || "0");
    if (!reduceOnly && initialMargin > availBal) {
      setError(
        `Insufficient available margin ($${availBal.toLocaleString(undefined, { maximumFractionDigits: 2 })} available, $${initialMargin.toLocaleString(undefined, { maximumFractionDigits: 2 })} required). Deposit funds or reduce order size.`,
      );
      return;
    }

    setLoading(true);
    setError(null);
    setSuccess(null);

    const finalPrice =
      orderType === "LIMIT"
        ? snapToTick(normalizeDecimal(price.trim()), activeMarket?.tickSize || "1")
        : undefined;
    const finalQty = snapToTick(
      normalizeDecimal(qty.trim()),
      activeMarket?.stepSize || "0.001",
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
        setTimeout(() => setSuccess(null), 3000);
      }

      await fetchLiveUser();
    } catch (err: any) {
      setError(
        err.response?.data?.message ||
          err.response?.data?.error ||
          "Failed to place order. Check margin requirements.",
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
