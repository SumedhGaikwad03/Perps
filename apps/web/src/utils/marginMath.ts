import { Decimal, safeDecimal, toDecimalOrZero } from "common/decimal";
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
  const dPrice = safeDecimal(price);
  const dLev = safeDecimal(leverage);
  const dMmr = safeDecimal(mmr) ?? new Decimal(DEFAULT_MMR);
  if (!dPrice || !dLev || dPrice.lte(0) || dLev.lte(0)) {
    return 0;
  }

  const dInvLev = new Decimal(1).dividedBy(dLev);
  const dFactor =
    side === "LONG"
      ? new Decimal(1).minus(dInvLev).plus(dMmr)
      : new Decimal(1).plus(dInvLev).minus(dMmr);
  return Decimal.max(0, dPrice.times(dFactor)).toNumber();
}

export function resolvePositionMarkPrice(
  pos: Position,
  markets: Market[],
  activeMarketId?: string,
  liveMarkPrice?: string,
): number {
  const marketIdStr = String(pos.marketId || "");
  const marketObj = markets.find((m) => m.id === marketIdStr);
  const dEntry = toDecimalOrZero(pos.entryPrice);
  const dLiveMark = safeDecimal(liveMarkPrice);
  const dMarketMark = safeDecimal(
    marketObj?.markPrice || marketObj?.lastTradedPrice,
  );

  if (activeMarketId === marketIdStr && dLiveMark?.gt(0)) {
    return dLiveMark.toNumber();
  }
  return (dMarketMark?.gt(0) ? dMarketMark : dEntry).toNumber();
}

export function calculatePositionMetrics(pos: Position, markPrice: number) {
  const dEntry = toDecimalOrZero(pos.entryPrice);
  const dSize = toDecimalOrZero(pos.qty);
  const dMargin = safeDecimal(pos.margin) ?? new Decimal(1);
  const dLev = safeDecimal(pos.leverage) ?? new Decimal(1);
  const dMark = safeDecimal(markPrice) ?? dEntry;

  const dPnl =
    pos.side === "LONG"
      ? dMark.minus(dEntry).times(dSize)
      : dEntry.minus(dMark).times(dSize);
  const dRoe = dMargin.gt(0)
    ? dPnl.dividedBy(dMargin).times(100)
    : new Decimal(0);

  const entryNum = dEntry.toNumber();
  const levNum = dLev.toNumber();
  const estLiqPrice = estimateLiquidationPrice(pos.side, entryNum, levNum);
  const dProvidedLiq = safeDecimal(pos.liquidationPrice);
  const finalLiq = dProvidedLiq?.gt(0) ? dProvidedLiq.toNumber() : estLiqPrice;

  return {
    entryNum,
    sizeNum: dSize.toNumber(),
    marginNum: dMargin.toNumber(),
    levNum,
    pnl: dPnl.toNumber(),
    roe: dRoe.toNumber(),
    estLiqPrice,
    finalLiq,
  };
}

export function filterActiveOpenOrders(openOrders: OpenOrder[]): OpenOrder[] {
  return openOrders.filter((o) => {
    if (o.status === "FILLED" || o.status === "CANCELLED") return false;
    const dQty = toDecimalOrZero(o.qty);
    const dFilled = toDecimalOrZero(o.filledQty);
    return !(dQty.gt(0) && dFilled.gte(dQty));
  });
}

export function getOpenOrderLockedMargin(
  order: OpenOrder,
  fallbackLeverage = 5,
): number {
  if (order.reduceOnly) return 0;

  const dExplicit = safeDecimal(order.lockedMargin);
  if (dExplicit && !dExplicit.isNeg()) {
    return dExplicit.toNumber();
  }

  const dRemainingQty = Decimal.max(
    0,
    toDecimalOrZero(order.qty).minus(toDecimalOrZero(order.filledQty)),
  );
  const dPrice = toDecimalOrZero(order.price);
  const dParsedLev = safeDecimal(order.leverage);
  const dLev = dParsedLev?.gt(0) ? dParsedLev : new Decimal(fallbackLeverage);
  return dRemainingQty.times(dPrice).dividedBy(dLev).toNumber();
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
  const { wallet, positions, openOrders, markets, activeMarket, markPrice } =
    params;

  let dPositionMargin = new Decimal(0);
  let dTotalNotional = new Decimal(0);
  let dTotalUnrealizedPnl = new Decimal(0);

  for (const pos of positions) {
    dPositionMargin = dPositionMargin.plus(toDecimalOrZero(pos.margin));
    const dSize = toDecimalOrZero(pos.qty).abs();
    const markToUse = resolvePositionMarkPrice(
      pos,
      markets,
      activeMarket?.id,
      markPrice,
    );
    const { pnl } = calculatePositionMetrics(pos, markToUse);
    dTotalUnrealizedPnl = dTotalUnrealizedPnl.plus(toDecimalOrZero(pnl));
    dTotalNotional = dTotalNotional.plus(dSize.times(markToUse));
  }

  const activeOpenOrders = filterActiveOpenOrders(openOrders);
  let dRestingOrderMargin = new Decimal(0);
  for (const o of activeOpenOrders) {
    dRestingOrderMargin = dRestingOrderMargin.plus(getOpenOrderLockedMargin(o));
  }

  const dWalletLocked = toDecimalOrZero(wallet.amountLocked);
  const dOrderMargin = Decimal.max(dWalletLocked, dRestingOrderMargin);
  const dTotalLockedMargin = dPositionMargin.plus(dOrderMargin);
  const dAvailableCollateral = toDecimalOrZero(wallet.amountAvail);
  const dTotalEquity = dAvailableCollateral
    .plus(dTotalLockedMargin)
    .plus(dTotalUnrealizedPnl);

  const marginUsagePct = dTotalEquity.gt(0)
    ? Decimal.min(
        100,
        Decimal.max(0, dTotalLockedMargin.dividedBy(dTotalEquity).times(100)),
      ).toNumber()
    : 0;
  const dMaintenanceMargin = dTotalNotional.times(DEFAULT_MMR);
  const dLiquidationBuffer = Decimal.max(
    0,
    dTotalEquity.minus(dMaintenanceMargin),
  );
  const effectiveLeverage = dTotalEquity.gt(0)
    ? dTotalNotional.dividedBy(dTotalEquity).toFixed(2)
    : "0.00";

  return {
    positionMargin: dPositionMargin.toNumber(),
    orderMargin: dOrderMargin.toNumber(),
    totalLockedMargin: dTotalLockedMargin.toNumber(),
    availableCollateral: dAvailableCollateral.toNumber(),
    totalEquity: dTotalEquity.toNumber(),
    totalUnrealizedPnl: dTotalUnrealizedPnl.toNumber(),
    totalNotional: dTotalNotional.toNumber(),
    marginUsagePct,
    maintenanceMargin: dMaintenanceMargin.toNumber(),
    liquidationBuffer: dLiquidationBuffer.toNumber(),
    effectiveLeverage,
    activeOpenOrders,
  };
}
