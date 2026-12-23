import type React from "react";

interface StatusFooterProps {
  wsConnected: boolean;
  onOpenArchitecture?: () => void;
}

export const StatusFooter: React.FC<StatusFooterProps> = ({
  wsConnected,
  onOpenArchitecture,
}) => {
  return (
    <footer className="hidden lg:flex h-7 shrink-0 items-center justify-between border-t border-borderDark bg-canvas px-4 text-[11px] text-slate-500 select-none">
      <div className="flex items-center gap-3">
        <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              wsConnected ? "bg-bid" : "animate-pulse bg-amber-400"
            }`}
          />
          {wsConnected ? "Operational" : "Reconnecting"}
        </span>
        <span className="text-slate-700">|</span>
        <span className="text-slate-400">
          {wsConnected ? "Real-time CLOB WS Active" : "Awaiting Market Feed"}
        </span>
      </div>

      <div className="flex items-center gap-3">
        <span className="font-mono text-slate-400">
          PackBag Perps · 2.5% MMR · 1h Funding
        </span>
        {onOpenArchitecture && (
          <>
            <span className="text-slate-700">|</span>
            <button
              type="button"
              onClick={onOpenArchitecture}
              className="font-medium text-slate-400 transition hover:text-white"
            >
              Engine Specs
            </button>
          </>
        )}
      </div>
    </footer>
  );
};
