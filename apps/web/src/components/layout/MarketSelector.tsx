import { safeDecimal } from "common";
import { ChevronDown, Plus, PlusCircle } from "lucide-react";
import type React from "react";
import { useState } from "react";
import type { Market } from "../../types";

interface MarketSelectorProps {
  markets: Market[];
  activeMarket: Market | null;
  onSelectMarket: (market: Market) => void;
  onOpenCreateMarket?: () => void;
}

export const MarketSelector: React.FC<MarketSelectorProps> = ({
  markets,
  activeMarket,
  onSelectMarket,
  onOpenCreateMarket,
}) => {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <div className="relative">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-2 rounded-lg border border-borderDark bg-canvas px-2.5 py-1 text-sm font-bold text-white hover:border-slate-500"
        >
          <span>{activeMarket?.symbol || "Select Market"}</span>
          <ChevronDown className="h-4 w-4 text-slate-400" />
        </button>

        {isOpen && (
          <div className="absolute left-0 top-full z-50 mt-1 w-64 rounded-lg border border-borderDark bg-panel p-1.5 shadow-2xl">
            <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <span>Perpetual Markets</span>
              <span className="text-[9px] text-slate-500">
                {markets.length} active
              </span>
            </div>
            <div className="max-h-60 overflow-y-auto space-y-0.5">
              {markets.map((m) => {
                const dPrice = safeDecimal(m.markPrice || m.lastTradedPrice);
                return (
                  <button
                    type="button"
                    key={m.id}
                    onClick={() => {
                      setIsOpen(false);
                      onSelectMarket(m);
                    }}
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium transition ${
                      activeMarket?.id === m.id
                        ? "bg-accent/20 text-white font-bold"
                        : "text-slate-200 hover:bg-surface"
                    }`}
                  >
                    <span className="font-bold">{m.symbol}</span>
                    <span className="font-mono text-slate-400">
                      {dPrice?.gt(0)
                        ? `$${dPrice.toNumber().toLocaleString()}`
                        : "—"}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="mt-1 border-t border-borderDark/60 pt-1">
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  onOpenCreateMarket?.();
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-md bg-accent/10 px-2 py-1.5 text-xs font-semibold text-accent hover:bg-accent hover:text-white transition"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add New Market</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => onOpenCreateMarket?.()}
        title="Add New Perpetual Market"
        className="flex items-center gap-1 rounded-lg border border-borderDark bg-canvas px-2 py-1 text-xs font-semibold text-slate-300 hover:border-accent hover:text-accent transition"
      >
        <PlusCircle className="h-3.5 w-3.5 text-accent" />
        <span className="hidden min-[1800px]:inline">Add Market</span>
      </button>
    </div>
  );
};
