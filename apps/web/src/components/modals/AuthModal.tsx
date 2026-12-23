import { Lock, Sparkles, User as UserIcon, X } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { authService, getApiErrorMessage } from "../../services/api";
import { useAuthStore } from "../../stores/useAuthStore";

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({ isOpen, onClose }) => {
  const [isSignUp, setIsSignUp] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const { login, loginAsDemo, demoLoading, demoError, clearDemoError } =
    useAuthStore();

  if (!isOpen) return null;

  const handleDemoStart = async () => {
    setError(null);
    const ok = await loginAsDemo();
    if (ok) {
      onClose();
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    clearDemoError();
    setLoading(true);

    try {
      if (isSignUp) {
        const signupRes = await authService.signup(username, password);
        const signinRes = await authService.signin(username, password);
        login({
          id: signupRes.id || signinRes.id || "",
          username,
          token: signinRes.token,
        });
      } else {
        const signinRes = await authService.signin(username, password);
        login({
          id: signinRes.id || "",
          username,
          token: signinRes.token,
        });
      }

      setUsername("");
      setPassword("");
      onClose();
    } catch (err: unknown) {
      setError(
        getApiErrorMessage(
          err,
          "Authentication failed. Please verify credentials.",
        ),
      );
    } finally {
      setLoading(false);
    }
  };

  const displayedError = error || demoError;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
      <div className="relative w-full max-w-md rounded-2xl border border-borderDark bg-panel p-6 shadow-2xl">
        <button
          type="button"
          onClick={onClose}
          className="absolute right-4 top-4 rounded-lg p-1 text-slate-400 transition hover:bg-surface hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>

        <h2 className="text-xl font-bold tracking-tight text-white">
          {isSignUp ? "Create Trading Account" : "Trade on PackBag"}
        </h2>
        <p className="mt-1 text-xs text-slate-400">
          Start immediately with an isolated demo wallet, or sign in with your
          credentials.
        </p>

        {/* 1-Click Demo Entry */}
        <button
          type="button"
          onClick={handleDemoStart}
          disabled={demoLoading || loading}
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-white py-2.5 px-4 text-sm font-bold text-black transition hover:bg-slate-200 disabled:opacity-50"
        >
          <Sparkles className="h-4 w-4" />
          <span>
            {demoLoading
              ? "Creating Demo Session..."
              : "1-Click Demo ($25,000 Paper Margin)"}
          </span>
        </button>

        <div className="my-5 flex items-center gap-3 text-[11px] uppercase tracking-wider text-slate-500">
          <div className="h-px flex-1 bg-borderDark" />
          <span>or with account</span>
          <div className="h-px flex-1 bg-borderDark" />
        </div>

        {displayedError && (
          <div className="mb-4 rounded-lg border border-ask/25 bg-ask/10 p-3 text-xs text-rose-300">
            {displayedError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="auth-username"
              className="block text-xs font-medium text-slate-300"
            >
              Username
            </label>
            <div className="relative mt-1">
              <UserIcon className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                id="auth-username"
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="trader_01"
                className="w-full rounded-lg border border-borderDark bg-canvas py-2 pl-9 pr-3 text-sm text-white placeholder-slate-600 focus:border-slate-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="auth-password"
              className="block text-xs font-medium text-slate-300"
            >
              Password
            </label>
            <div className="relative mt-1">
              <Lock className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
              <input
                id="auth-password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-lg border border-borderDark bg-canvas py-2 pl-9 pr-3 text-sm text-white placeholder-slate-600 focus:border-slate-500 focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={loading || demoLoading}
            className="w-full rounded-xl border border-borderDark bg-surface py-2.5 text-sm font-semibold text-white transition hover:border-slate-500 hover:bg-surfaceHover disabled:opacity-50"
          >
            {loading
              ? "Processing..."
              : isSignUp
                ? "Sign Up & Trade"
                : "Sign In"}
          </button>
        </form>

        <div className="mt-4 text-center text-xs text-slate-400">
          {isSignUp ? "Already have an account?" : "Don't have an account?"}{" "}
          <button
            type="button"
            onClick={() => {
              setIsSignUp(!isSignUp);
              setError(null);
              clearDemoError();
            }}
            className="font-medium text-white hover:underline"
          >
            {isSignUp ? "Sign In" : "Create one"}
          </button>
        </div>
      </div>
    </div>
  );
};
