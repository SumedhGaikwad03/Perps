import type { Market, Position } from "../types";

export function findActiveMarketPosition(
  positions: Position[],
  activeMarket?: Market | null,
): Position | undefined {
  return positions.find((p) => {
    const marketIdStr = String(p.marketId || "");
    const posSymbol = (p.symbol || "").toUpperCase();
    const activeSymbol = (activeMarket?.symbol || "").toUpperCase();
    const posBase = (p.baseToken || "").toUpperCase();
    const activeBase = (activeMarket?.baseToken || "").toUpperCase();

    return (
      marketIdStr === activeMarket?.id ||
      posSymbol === activeSymbol ||
      (posBase && activeBase && posBase === activeBase) ||
      (posSymbol.includes("BTC") && activeSymbol.includes("BTC"))
    );
  });
}

// Floor quick-sizing percentages to stepSize so Max never rounds above available collateral.
export function calculatePercentageOrderQty(params: {
  pct: number;
  stepSize?: string;
  reduceOnly: boolean;
  activeMarketPosition?: Position;
  availableBalance: string;
  leverage: string;
  effectivePrice: number;
}): string | null {
  const {
    pct,
    stepSize = "0.001",
    reduceOnly,
    activeMarketPosition,
    availableBalance,
    leverage,
    effectivePrice,
  } = params;

  const step = parseFloat(stepSize) || 0.001;
  const decimals = stepSize.includes(".")
    ? (stepSize.split(".")[1] || "").length
    : 0;

  if (reduceOnly && activeMarketPosition) {
    const posQty = parseFloat(activeMarketPosition.qty || "0");
    if (posQty > 0) {
      const floored = Math.floor((posQty * pct) / step + 1e-12) * step;
      return floored.toFixed(decimals);
    }
  }

  const availBal = parseFloat(availableBalance || "0");
  if (availBal <= 0 || effectivePrice <= 0) return null;

  const lev = Math.max(1, parseFloat(leverage || "1"));
  const targetMargin = availBal * pct;
  const targetNotional = targetMargin * lev;
  const calcQty = targetNotional / effectivePrice;
  const floored = Math.floor(calcQty / step + 1e-12) * step;
  return floored.toFixed(decimals);
}

export function getReduceOnlyValidationState(params: {
  reduceOnly: boolean;
  side: "BID" | "ASK";
  numericQty: number;
  activeMarketPosition?: Position;
  marketSymbol?: string;
}): {
  isReduceDirectionInvalid: boolean;
  isReduceQtyExceeded: boolean;
  reduceDirectionError: string | null;
} {
  const {
    reduceOnly,
    side,
    numericQty,
    activeMarketPosition,
    marketSymbol = "BTC_USDC",
  } = params;

  const isLong = side === "BID";
  const activePosQty = parseFloat(activeMarketPosition?.qty || "0");

  const isReduceDirectionInvalid =
    reduceOnly &&
    (!activeMarketPosition ||
      (activeMarketPosition.side === "SHORT" && !isLong) ||
      (activeMarketPosition.side === "LONG" && isLong));

  const isReduceQtyExceeded =
    reduceOnly &&
    !!activeMarketPosition &&
    !isReduceDirectionInvalid &&
    numericQty > activePosQty;

  const reduceDirectionError = !activeMarketPosition
    ? `No active ${marketSymbol} position found to reduce.`
    : activeMarketPosition.side === "SHORT" && !isLong
    ? "You hold a SHORT position. Switch to Long / Buy to reduce it."
    : activeMarketPosition.side === "LONG" && isLong
    ? "You hold a LONG position. Switch to Short / Sell to reduce it."
    : isReduceQtyExceeded
    ? `Reduce quantity (${numericQty}) cannot exceed your open position (${activeMarketPosition.qty}).`
    : null;

  return {
    isReduceDirectionInvalid,
    isReduceQtyExceeded,
    reduceDirectionError,
  };
}
