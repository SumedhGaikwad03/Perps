import { Decimal, safeDecimal } from "common/decimal";
import { MAX_LEVERAGE } from "common/trading";
import type { Market, Position } from "../types";

// shared market filter matching strictly by marketId, falling back to exact symbol only when marketId is missing
export function matchesMarket(
  item: { marketId?: string; symbol?: string },
  activeMarket?: Pick<Market, "id" | "symbol"> | null,
): boolean {
  if (!activeMarket) return true;
  const itemMarketId = String(item.marketId || "");
  if (itemMarketId) {
    return itemMarketId === activeMarket.id;
  }
  const itemSymbol = (item.symbol || "").toUpperCase();
  const activeSymbol = (activeMarket.symbol || "").toUpperCase();
  return Boolean(itemSymbol && activeSymbol && itemSymbol === activeSymbol);
}

export function findActiveMarketPosition(
  positions: Position[],
  activeMarket?: Market | null,
): Position | undefined {
  return positions.find((p) => matchesMarket(p, activeMarket));
}

// floor quick-sizing percentages to stepSize using Decimal so Max never exceeds available balance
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

  const dPct = safeDecimal(pct);
  if (!dPct || dPct.lte(0)) return null;

  const dStepRaw = safeDecimal(stepSize);
  const dStep = dStepRaw?.gt(0) ? dStepRaw : new Decimal("0.001");
  const decimals = dStep.decimalPlaces();

  const floorToStep = (dRaw: Decimal): string => {
    const floored = dRaw
      .dividedBy(dStep)
      .plus("1e-12")
      .floor()
      .times(dStep);
    return (floored.isZero() ? new Decimal(0) : floored).toFixed(decimals);
  };

  if (reduceOnly && activeMarketPosition) {
    const dPosQty = safeDecimal(activeMarketPosition.qty);
    if (dPosQty?.gt(0)) {
      return floorToStep(dPosQty.times(dPct));
    }
  }

  const dAvail = safeDecimal(availableBalance);
  const dPrice = safeDecimal(effectivePrice);
  if (!dAvail || dAvail.lte(0) || !dPrice || dPrice.lte(0)) return null;

  const dLevRaw = safeDecimal(leverage);
  const dLev = dLevRaw?.gt(1)
    ? Decimal.min(dLevRaw, MAX_LEVERAGE)
    : new Decimal(1);
  const dCalcQty = dAvail.times(dPct).times(dLev).dividedBy(dPrice);
  return floorToStep(dCalcQty);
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
  const dQty = safeDecimal(numericQty);
  const dActivePosQty = safeDecimal(activeMarketPosition?.qty) ?? new Decimal(0);

  const isReduceDirectionInvalid =
    reduceOnly &&
    (!activeMarketPosition ||
      (activeMarketPosition.side === "SHORT" && !isLong) ||
      (activeMarketPosition.side === "LONG" && isLong));

  const isReduceQtyExceeded =
    reduceOnly &&
    Boolean(activeMarketPosition) &&
    !isReduceDirectionInvalid &&
    Boolean(dQty?.gt(dActivePosQty));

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
