import {
  DEFAULT_MMR,
  type Market,
  type OpenOrder,
  type Position,
  type UserWallet,
} from "../types";

export function estimateLiquidationPrice(
  side: "LONG" | "SHORT",
  price: number,
  leverage: number,
  mmr: number = DEFAULT_MMR,
): number {
  if (!Number.isFinite(price) || !Number.isFinite(leverage) || price <= 0 || leverage <= 0) {
    return 0;
  }
  return side === "LONG"
    ? Math.max(0, price * (1 - 1 / leverage + mmr))
    : price * (1 + 1 / leverage - mmr);
}

export function resolvePositionMarkPrice(
  pos: Position,
  markets: Market[],
  activeMarketId?: string,
  liveMarkPrice?: string,
): number {
  const marketIdStr = String(pos.marketId || "");
  const marketObj = markets.find((m) => m.id === marketIdStr);
  const entryNum = parseFloat(pos.entryPrice || "0");
  const liveMarkNum = parseFloat(liveMarkPrice || "0");
  const marketMarkNum = parseFloat(
    marketObj?.markPrice || marketObj?.lastTradedPrice || "0",
  );

  if (activeMarketId === marketIdStr && liveMarkNum > 0) {
    return liveMarkNum;
  }
  return marketMarkNum > 0 ? marketMarkNum : entryNum;
}

export function calculatePositionMetrics(pos: Position, markPrice: number) {
  const entryNum = parseFloat(pos.entryPrice || "0");
  const sizeNum = parseFloat(pos.qty || "0");
  const marginNum = parseFloat(pos.margin || "1");
  const levNum = parseFloat(pos.leverage || "1");

  const pnl =
    pos.side === "LONG"
      ? (markPrice - entryNum) * sizeNum
      : (entryNum - markPrice) * sizeNum;
  const roe = marginNum > 0 ? (pnl / marginNum) * 100 : 0;
  const estLiqPrice = estimateLiquidationPrice(pos.side, entryNum, levNum);
  const finalLiq =
    pos.liquidationPrice && parseFloat(pos.liquidationPrice) > 0
      ? parseFloat(pos.liquidationPrice)
      : estLiqPrice;

  return {
    entryNum,
    sizeNum,
    marginNum,
    levNum,
    pnl,
    roe,
    estLiqPrice,
    finalLiq,
  };
}

export function filterActiveOpenOrders(openOrders: OpenOrder[]): OpenOrder[] {
  return openOrders.filter((o) => {
    if (o.status === "FILLED" || o.status === "CANCELLED") return false;
    const q = parseFloat(o.qty || "0");
    const f = parseFloat(o.filledQty || "0");
    return !(q > 0 && f >= q);
  });
}

export function getOpenOrderLockedMargin(
  order: OpenOrder,
  fallbackLeverage = 5,
): number {
  if (order.reduceOnly) return 0;

  if (order.lockedMargin !== undefined && order.lockedMargin !== "") {
    const explicit = parseFloat(order.lockedMargin);
    if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  }

  const remainingQty = Math.max(
    0,
    parseFloat(order.qty || "0") - parseFloat(order.filledQty || "0"),
  );
  const price = parseFloat(order.price || "0");
  const parsedLev = parseFloat(order.leverage || "");
  const lev = Number.isFinite(parsedLev) && parsedLev > 0 ? parsedLev : fallbackLeverage;
  return (remainingQty * price) / lev;
}

export interface PortfolioSummary {
  positionMargin: number;
  orderMargin: number;
  totalLockedMargin: number;
  availableCollateral: number;
  totalEquity: number;
  totalUnrealizedPnl: number;
  totalNotional: number;
  marginUsagePct: number;
  maintenanceMargin: number;
  liquidationBuffer: number;
  effectiveLeverage: string;
  activeOpenOrders: OpenOrder[];
}

export function computePortfolioSummary(params: {
  wallet: UserWallet;
  positions: Position[];
  openOrders: OpenOrder[];
  markets: Market[];
  activeMarket?: Market | null;
  markPrice?: string;
}): PortfolioSummary {
  const { wallet, positions, openOrders, markets, activeMarket, markPrice } = params;

  const positionMargin = positions.reduce(
    (acc, pos) => acc + parseFloat(pos.margin || "0"),
    0,
  );

  let totalNotional = 0;
  let totalUnrealizedPnl = 0;

  for (const pos of positions) {
    const size = parseFloat(pos.qty || "0");
    const markToUse = resolvePositionMarkPrice(
      pos,
      markets,
      activeMarket?.id,
      markPrice,
    );
    const { pnl } = calculatePositionMetrics(pos, markToUse);
    totalUnrealizedPnl += pnl;
    totalNotional += Math.abs(size * markToUse);
  }

  const activeOpenOrders = filterActiveOpenOrders(openOrders);
  const restingOrderMargin = activeOpenOrders.reduce(
    (acc, o) => acc + getOpenOrderLockedMargin(o),
    0,
  );

  const walletLockedNum = parseFloat(wallet.amountLocked || "0");
  const orderMargin = Math.max(walletLockedNum, restingOrderMargin);

  const totalLockedMargin = positionMargin + orderMargin;
  const availableCollateral = parseFloat(wallet.amountAvail || "0");
  const totalEquity = availableCollateral + totalLockedMargin + totalUnrealizedPnl;

  const marginUsagePct =
    totalEquity > 0
      ? Math.min(100, Math.max(0, (totalLockedMargin / totalEquity) * 100))
      : 0;
  const maintenanceMargin = totalNotional * DEFAULT_MMR;
  const liquidationBuffer = Math.max(0, totalEquity - maintenanceMargin);
  const effectiveLeverage =
    totalEquity > 0 ? (totalNotional / totalEquity).toFixed(2) : "0.00";

  return {
    positionMargin,
    orderMargin,
    totalLockedMargin,
    availableCollateral,
    totalEquity,
    totalUnrealizedPnl,
    totalNotional,
    marginUsagePct,
    maintenanceMargin,
    liquidationBuffer,
    effectiveLeverage,
    activeOpenOrders,
  };
}
