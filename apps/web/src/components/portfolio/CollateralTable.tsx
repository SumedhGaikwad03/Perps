import { Wallet } from "lucide-react";
import type React from "react";

interface CollateralTableProps {
  availableCollateral: number;
  positionMargin: number;
  orderMargin: number;
  totalLockedMargin: number;
  onOpenDeposit: () => void;
  onOpenWithdraw?: () => void;
}

export const CollateralTable: React.FC<CollateralTableProps> = ({
  availableCollateral,
  positionMargin,
  orderMargin,
  totalLockedMargin,
  onOpenDeposit,
  onOpenWithdraw,
}) => {
  return (
    <div className="rounded-xl border border-borderDark bg-panel overflow-hidden shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-borderDark bg-surface/40">
        <div className="flex items-center gap-2">
          <Wallet className="h-4 w-4 text-slate-300" />
          <h2 className="text-xs font-bold text-white uppercase tracking-wider">
            Collateral Assets
          </h2>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenDeposit}
            className="text-xs text-white hover:underline font-bold"
          >
            + Deposit USDC
          </button>
          {onOpenWithdraw && (
            <button
              type="button"
              onClick={onOpenWithdraw}
              className="text-xs text-ask hover:underline font-bold"
            >
              - Withdraw USDC
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left font-mono text-xs">
          <thead>
            <tr className="border-b border-borderDark text-[11px] uppercase tracking-wider text-slate-400 bg-surface/20">
              <th className="py-2.5 px-4">Asset</th>
              <th className="py-2.5 px-4">Total Balance</th>
              <th className="py-2.5 px-4">Available (Free)</th>
              <th className="py-2.5 px-4">Locked in Positions</th>
              <th className="py-2.5 px-4">Locked in Orders</th>
              <th className="py-2.5 px-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-borderDark">
            <tr>
              <td className="py-3 px-4">
                <div className="flex items-center gap-2">
                  <div className="flex h-7 w-7 items-center justify-center rounded-full bg-blue-500/20 text-blue-400 font-bold text-xs">
                    $
                  </div>
                  <div>
                    <div className="font-bold text-white">USDC</div>
                    <div className="text-[10px] text-slate-400 font-sans">
                      USD Coin (Settlement Asset)
                    </div>
                  </div>
                </div>
              </td>
              <td className="py-3 px-4 font-bold text-white">
                $
                {(availableCollateral + totalLockedMargin).toLocaleString(
                  undefined,
                  { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                )}
              </td>
              <td className="py-3 px-4 text-emerald-400 font-bold">
                $
                {availableCollateral.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </td>
              <td className="py-3 px-4 text-slate-300">
                $
                {positionMargin.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </td>
              <td className="py-3 px-4 text-slate-300">
                $
                {orderMargin.toLocaleString(undefined, {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })}
              </td>
              <td className="py-3 px-4 text-right">
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={onOpenDeposit}
                    className="rounded-lg bg-white px-2.5 py-1 text-xs font-bold text-black hover:bg-slate-200 transition"
                  >
                    Deposit
                  </button>
                  {onOpenWithdraw && (
                    <button
                      type="button"
                      onClick={onOpenWithdraw}
                      className="rounded bg-ask/20 border border-ask/40 px-2.5 py-1 text-xs font-bold text-ask hover:bg-ask hover:text-white transition"
                    >
                      Withdraw
                    </button>
                  )}
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
};
