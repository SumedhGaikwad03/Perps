import { toDecimalOrZero } from "common/decimal";
import {
  Activity,
  Cpu,
  Database,
  Layers,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import type React from "react";

interface ArchitectureModalProps {
  isOpen: boolean;
  onClose: () => void;
  wsConnected: boolean;
  insuranceFundBalance: string;
}

const SPECS = [
  {
    icon: Cpu,
    title: "Deterministic CLOB Engine",
    badge: "apps/engine",
    detail:
      "Single-process Bun matching engine holding orderbooks, balances, and positions in RAM using Decimal.js precision and serialized command locks.",
  },
  {
    icon: Layers,
    title: "Redis Streams + Pub/Sub Loopback",
    badge: "apps/backend · apps/ws",
    detail:
      "REST gateway dispatches commands via per-instance Redis loopback; WebSocket gateway fans out L2 orderbook depth, trades, and private user snapshots.",
  },
  {
    icon: Database,
    title: "Coalesced Event Persistence",
    badge: "apps/db-events · Prisma 7",
    detail:
      "Dedicated stream consumer batches fills, order transitions, and coalesced wallet/position snapshots into atomic PostgreSQL transactions.",
  },
  {
    icon: ShieldCheck,
    title: "Risk, Liquidations & Funding",
    badge: "2.5% MMR · 1h TWAP",
    detail:
      "Live Binance mark-price oracle drives 1-second liquidation sweeps, ADL fallback, hourly TWAP funding settlements, and a 0.02% fee Insurance Fund.",
  },
] as const;

export const ArchitectureModal: React.FC<ArchitectureModalProps> = ({
  isOpen,
  onClose,
  wsConnected,
  insuranceFundBalance,
}) => {
  if (!isOpen) return null;

  const reserve = toDecimalOrZero(insuranceFundBalance).toNumber();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
      <div className="relative w-full max-w-2xl rounded-2xl border border-borderDark bg-panel p-6 shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 rounded-lg p-1 text-slate-400 transition hover:bg-surface hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-borderDark bg-surface text-bid">
            <Activity className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-lg font-bold tracking-tight text-white">
              PackBag Engine &amp; Architecture
            </h2>
            <p className="text-xs text-slate-400">
              Event-driven perpetual futures exchange running live simulated
              liquidity
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${
              wsConnected
                ? "border-bid/30 bg-bid/10 text-bid"
                : "border-amber-500/30 bg-amber-500/10 text-amber-300"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                wsConnected ? "bg-bid animate-pulse" : "bg-amber-400"
              }`}
            />
            {wsConnected ? "WS Feed Connected" : "WS Reconnecting"}
          </span>

          <span className="inline-flex items-center gap-1.5 rounded-full border border-borderDark bg-canvas px-2.5 py-1 text-slate-300">
            <ShieldCheck className="h-3.5 w-3.5 text-bid" />
            Insurance Fund: $
            {reserve.toLocaleString(undefined, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}
          </span>

          <span className="inline-flex items-center gap-1.5 rounded-full border border-borderDark bg-canvas px-2.5 py-1 text-slate-300">
            <Sparkles className="h-3.5 w-3.5 text-bid" />
            Max Leverage: 20x · MMR: 2.5%
          </span>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {SPECS.map((item) => {
            const Icon = item.icon;
            return (
              <div
                key={item.title}
                className="rounded-xl border border-borderDark bg-canvas/80 p-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <Icon className="h-4 w-4 text-bid shrink-0" />
                    <span>{item.title}</span>
                  </div>
                </div>
                <div className="mt-1 font-mono text-[10px] text-slate-500">
                  {item.badge}
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-400">
                  {item.detail}
                </p>
              </div>
            );
          })}
        </div>

        <div className="mt-4 rounded-xl border border-borderDark bg-surface/50 px-3.5 py-2.5 text-[11px] text-slate-400">
          <span className="font-semibold text-slate-200">
            Isolated Demo Mode:
          </span>{" "}
          1-Click Demo accounts start with $25,000 in paper USDC collateral
          and are automatically purged after 24h via engine and worker cleanup.
        </div>
      </div>
    </div>
  );
};
