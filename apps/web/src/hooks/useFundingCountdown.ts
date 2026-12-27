import { Decimal, safeDecimal } from "common/decimal";
import { useEffect, useState } from "react";
import { useMarketStore } from "../stores/useMarketStore";
import { formatFundingRatePct } from "../utils/format";

// tracks top-of-hour funding countdown and live TWAP funding rate from engine/store
export function useFundingCountdown(): {
  countdown: string;
  fundingRate: string;
} {
  const [countdown, setCountdown] = useState("00:00:00");
  const [fundingRate, setFundingRate] = useState("+0.0000%");

  useEffect(() => {
    const updateCountdown = () => {
      const now = new Date();
      const nextHour = new Date(now);
      nextHour.setHours(now.getHours() + 1, 0, 0, 0);
      const diffMs = Math.max(0, nextHour.getTime() - now.getTime());

      const hours = Math.floor(diffMs / (1000 * 60 * 60));
      const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((diffMs % (1000 * 60)) / 1000);

      setCountdown(
        `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
      );

      const currentStore = useMarketStore.getState();
      const rawEngineRate =
        currentStore.orderbook.fundingRate ??
        currentStore.activeMarket?.fundingRate;
      const dEngineRate = safeDecimal(rawEngineRate);

      if (dEngineRate) {
        setFundingRate(formatFundingRatePct(dEngineRate.toString()));
        return;
      }

      const dMark = safeDecimal(currentStore.markPrice);
      const dLast = safeDecimal(currentStore.activeMarket?.lastTradedPrice);
      if (dMark?.gt(0) && dLast?.gt(0)) {
        const dPremium = dLast.minus(dMark).dividedBy(dMark);
        const dClamped = Decimal.min(
          Decimal.max(dPremium, new Decimal("-0.0005")),
          new Decimal("0.0005"),
        );
        setFundingRate(formatFundingRatePct(dClamped.toString()));
      } else {
        setFundingRate("+0.0000%");
      }
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, []);

  return { countdown, fundingRate };
}
