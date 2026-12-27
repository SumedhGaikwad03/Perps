import { safeDecimal } from "common/decimal";
import { ChevronDown, Plus, PlusCircle } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { Market } from "../../types";
import { TokenBadge } from "../common/TokenBadge";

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
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <div className="relative" ref={dropdownRef}>
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-2 rounded-lg px-2 py-1 text-sm font-bold text-white transition hover:bg-surface"
        >
          {activeMarket && (
            <TokenBadge symbol={activeMarket.symbol} size="sm" />
          )}
          <span>{activeMarket?.symbol || "Select Market"}</span>
          {activeMarket && (
            <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-medium text-slate-400">
              PERP
            </span>
          )}
          <ChevronDown className="h-4 w-4 text-slate-400" />
        </button>

        {isOpen && (
          <div className="absolute left-0 top-full z-50 mt-2 w-64 rounded-xl border border-white/10 bg-panel p-1.5 shadow-2xl">
            <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              <span>Perpetual Markets</span>
              <span className="text-[10px] text-slate-500">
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
                    className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                      activeMarket?.id === m.id
                        ? "bg-surface text-white font-semibold"
                        : "text-slate-200 hover:bg-surface/60"
                    }`}
                  >
                    <span className="flex items-center gap-2 font-semibold">
                      <TokenBadge symbol={m.symbol} size="sm" />
                      <span>{m.symbol}</span>
                    </span>
                    <span className="font-mono text-slate-400">
                      {dPrice?.gt(0)
                        ? `$${dPrice.toNumber().toLocaleString()}`
                        : "—"}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="mt-1 border-t border-borderDark pt-1">
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  onOpenCreateMarket?.();
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-surface px-2 py-1.5 text-xs font-semibold text-white hover:bg-surfaceHover transition"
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
        className="flex items-center gap-1 rounded-lg bg-surface/80 px-2 py-1 text-xs font-semibold text-slate-300 hover:bg-surface hover:text-white transition"
      >
        <PlusCircle className="h-3.5 w-3.5 text-slate-300" />
        <span className="hidden min-[1800px]:inline">Add Market</span>
      </button>
    </div>
  );
};
