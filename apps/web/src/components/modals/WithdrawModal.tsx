import { safeDecimal, toDecimalOrZero } from "common/decimal";
import { ArrowUpCircle, CheckCircle2, X } from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { getApiErrorMessage, walletService } from "../../services/api";
import { useAuthStore } from "../../stores/useAuthStore";
import { useUserStore } from "../../stores/useUserStore";

interface WithdrawModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const PRESET_AMOUNTS = ["500", "1000", "5000", "10000"];

export const WithdrawModal: React.FC<WithdrawModalProps> = ({
  isOpen,
  onClose,
}) => {
  const [amount, setAmount] = useState("1000");
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const wallet = useAuthStore((s) => s.wallet);
  const fetchLiveUser = useUserStore((s) => s.fetchLiveUser);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  if (!isOpen) return null;

  const dAvail = toDecimalOrZero(wallet.amountAvail);
  const availBal = dAvail.toNumber();
  const dWithdraw = safeDecimal(amount);

  const handleWithdraw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dWithdraw || dWithdraw.lte(0)) {
      setError("Please specify a valid withdrawal amount.");
      return;
    }

    if (dWithdraw.gt(dAvail)) {
      setError(
        `Cannot withdraw more than available balance ($${availBal.toLocaleString()}).`,
      );
      return;
    }

    setLoading(true);
    setError(null);
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }

    try {
      await walletService.withdraw(amount);
      await fetchLiveUser();
      setSuccess(true);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        setSuccess(false);
        onClose();
      }, 1200);
    } catch (err: unknown) {
      setError(
        getApiErrorMessage(err, "Failed to process collateral off-ramp."),
      );
    } finally {
      setLoading(false);
    }
  };

  const handleMaxClick = () => {
    if (dAvail.gt(0)) {
      setAmount(dAvail.toString());
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm">
      <div className="relative w-full max-w-md rounded-xl border border-borderDark bg-panel p-6 shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 text-slate-400 hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-ask/10 text-ask">
            <ArrowUpCircle className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-white">
              Off-Ramp Collateral (USDC)
            </h2>
            <p className="text-xs text-slate-400">
              Withdraw available margin funds from your wallet
            </p>
          </div>
        </div>

        {error && (
          <div className="mt-4 rounded-lg bg-red-500/10 border border-red-500/20 p-3 text-xs text-red-400">
            {error}
          </div>
        )}

        {success ? (
          <div className="my-8 flex flex-col items-center justify-center text-center">
            <CheckCircle2 className="h-12 w-12 text-bid animate-bounce" />
            <p className="mt-3 text-sm font-semibold text-white">
              Withdrawal Successful!
            </p>
            <p className="text-xs text-slate-400">
              -${(dWithdraw?.toNumber() ?? 0).toLocaleString()} USDC deducted from
              balance
            </p>
          </div>
        ) : (
          <form onSubmit={handleWithdraw} className="mt-6 space-y-4">
            <div>
              <div className="flex items-center justify-between text-xs font-medium text-slate-300">
                <label htmlFor="withdraw-amount-input">Amount (USDC)</label>
                <span className="text-slate-400">
                  Available:{" "}
                  <button
                    type="button"
                    onClick={handleMaxClick}
                    className="font-mono text-white hover:underline"
                  >
                    $
                    {availBal.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </button>
                </span>
              </div>
              <div className="relative mt-1">
                <input
                  id="withdraw-amount-input"
                  type="number"
                  step="any"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="w-full rounded-lg border border-borderDark bg-canvas py-2.5 pl-3 pr-16 text-base font-mono font-semibold text-white focus:border-slate-500 focus:outline-none"
                />
                <span className="absolute right-3 top-2.5 text-xs font-semibold text-slate-400">
                  USDC
                </span>
              </div>
            </div>

            <div className="grid grid-cols-4 gap-2">
              {PRESET_AMOUNTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setAmount(preset)}
                  className={`rounded-lg border py-1.5 text-xs font-mono font-medium transition ${
                    amount === preset
                      ? "border-ask bg-ask/10 text-ask"
                      : "border-borderDark bg-surface text-slate-300 hover:border-slate-500"
                  }`}
                >
                  ${Number.parseInt(preset, 10).toLocaleString()}
                </button>
              ))}
            </div>

            <button
              type="submit"
              disabled={loading || availBal <= 0}
              className="mt-2 w-full rounded-lg bg-ask py-2.5 text-sm font-semibold text-white shadow-lg shadow-ask/20 transition hover:bg-rose-600 disabled:opacity-50"
            >
              {loading ? "Confirming Off-Ramp..." : "Withdraw Collateral"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
