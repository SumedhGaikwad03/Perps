import axios from "axios";
import { create } from "zustand";
import {
  authService,
  configureAuthInterceptor,
  getApiErrorMessage,
} from "../services/api";
import type { UserProfile, UserWallet } from "../types";

interface AuthState {
  user: UserProfile | null;
  wallet: UserWallet;
  isAuthenticated: boolean;
  isAuthModalOpen: boolean;
  demoLoading: boolean;
  demoError: string | null;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  clearDemoError: () => void;
  login: (user: UserProfile) => void;
  loginAsDemo: () => Promise<boolean>;
  logout: () => void;
  verifySession: () => Promise<void>;
  setWallet: (wallet: UserWallet) => void;
}

const ZERO_WALLET: UserWallet = { amountAvail: "0", amountLocked: "0" };

export function loadStoredSession(): {
  user: UserProfile | null;
  isAuthenticated: boolean;
} {
  if (typeof localStorage === "undefined") {
    return { user: null, isAuthenticated: false };
  }

  try {
    const token = localStorage.getItem("perps_token");
    const rawUser = localStorage.getItem("perps_user");
    if (!token || !rawUser) {
      localStorage.removeItem("perps_token");
      localStorage.removeItem("perps_user");
      return { user: null, isAuthenticated: false };
    }

    const parsed = JSON.parse(rawUser) as Partial<UserProfile> | null;
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.username !== "string" ||
      !parsed.username
    ) {
      localStorage.removeItem("perps_token");
      localStorage.removeItem("perps_user");
      return { user: null, isAuthenticated: false };
    }

    return {
      user: { id: parsed.id, username: parsed.username, token },
      isAuthenticated: true,
    };
  } catch {
    localStorage.removeItem("perps_token");
    localStorage.removeItem("perps_user");
    return { user: null, isAuthenticated: false };
  }
}

export const useAuthStore = create<AuthState>((set, get) => {
  const initialSession = loadStoredSession();

  return {
    user: initialSession.user,
    wallet: ZERO_WALLET,
    isAuthenticated: initialSession.isAuthenticated,
    isAuthModalOpen: false,
    demoLoading: false,
    demoError: null,

    openAuthModal: () => set({ isAuthModalOpen: true, demoError: null }),
    closeAuthModal: () => set({ isAuthModalOpen: false, demoError: null }),
    clearDemoError: () => set({ demoError: null }),

    login: (user: UserProfile) => {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("perps_token", user.token);
        localStorage.setItem("perps_user", JSON.stringify(user));
      }
      set({
        user,
        isAuthenticated: true,
        wallet: ZERO_WALLET,
        demoError: null,
      });
    },

    loginAsDemo: async () => {
      if (get().demoLoading) return false;
      set({ demoLoading: true, demoError: null });
      try {
        const session = await authService.demoLogin();
        get().login({
          id: session.id,
          username: session.username,
          token: session.token,
        });
        set({
          wallet: {
            amountAvail: session.initialMargin || "25000",
            amountLocked: "0",
          },
          isAuthModalOpen: false,
        });
        return true;
      } catch (err: unknown) {
        set({
          demoError: getApiErrorMessage(
            err,
            "Could not create a demo account right now.",
          ),
        });
        return false;
      } finally {
        set({ demoLoading: false });
      }
    },

    logout: () => {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem("perps_token");
        localStorage.removeItem("perps_user");
      }
      set({
        user: null,
        isAuthenticated: false,
        wallet: ZERO_WALLET,
      });
    },

    verifySession: async () => {
      const current = get().user;
      if (!current?.token) return;

      try {
        const verified = await authService.me();
        if (verified && typeof verified.id === "string") {
          const updatedUser: UserProfile = {
            id: verified.id,
            username: verified.username,
            token: current.token,
          };
          if (typeof localStorage !== "undefined") {
            localStorage.setItem("perps_user", JSON.stringify(updatedUser));
          }
          set({ user: updatedUser, isAuthenticated: true });
        }
      } catch (err: unknown) {
        const status = axios.isAxiosError(err) ? err.response?.status : undefined;
        if (status === 401 || status === 403) {
          get().logout();
        }
      }
    },

    setWallet: (wallet: UserWallet) => set({ wallet }),
  };
});

configureAuthInterceptor({
  getToken: () =>
    useAuthStore.getState().user?.token ??
    (typeof localStorage !== "undefined"
      ? localStorage.getItem("perps_token")
      : null),
  onUnauthorized: () => {
    const state = useAuthStore.getState();
    const hasStored =
      typeof localStorage !== "undefined" &&
      Boolean(localStorage.getItem("perps_token"));
    if (state.isAuthenticated || hasStored) {
      state.logout();
    }
  },
});
