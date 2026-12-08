import { create } from "zustand";
import type { UserProfile, UserWallet } from "../types";
import { userService } from "../services/api";
import { wsManager } from "../services/websocket";
import { useUserStore } from "./useUserStore";

interface AuthState {
  user: UserProfile | null;
  wallet: UserWallet;
  isAuthenticated: boolean;
  isAuthModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  login: (user: UserProfile) => void;
  logout: () => void;
  fetchWallet: () => Promise<void>;
  setWallet: (wallet: UserWallet) => void;
}

export const useAuthStore = create<AuthState>((set) => {
  // always start logged out on fresh page load so stale tokens/usernames from old sessions never linger
  localStorage.removeItem("perps_token");
  localStorage.removeItem("perps_user");

  return {
    user: null,
    wallet: { amountAvail: "0", amountLocked: "0" },
    isAuthenticated: false,
    isAuthModalOpen: false,

    openAuthModal: () => set({ isAuthModalOpen: true }),
    closeAuthModal: () => set({ isAuthModalOpen: false }),

    login: (user: UserProfile) => {
      // clear any previous user's cached positions/orders/wallet before applying the new session
      useUserStore.getState().resetUserState();
      localStorage.setItem("perps_token", user.token);
      localStorage.setItem("perps_user", JSON.stringify(user));
      set({
        user,
        isAuthenticated: true,
        wallet: { amountAvail: "0", amountLocked: "0" },
      });
      wsManager.authenticate(user.token);
    },

    logout: () => {
      localStorage.removeItem("perps_token");
      localStorage.removeItem("perps_user");
      useUserStore.getState().resetUserState();
      set({
        user: null,
        isAuthenticated: false,
        wallet: { amountAvail: "0", amountLocked: "0" },
      });
    },

    setWallet: (wallet: UserWallet) => set({ wallet }),

    fetchWallet: async () => {
      try {
        const live = await userService.getLiveState();
        const data = live?.data || live;
        const balances = data?.balances;
        if (balances) {
          set({
            wallet: {
              amountAvail: String(balances.available_bal ?? balances.amountAvail ?? "0"),
              amountLocked: String(balances.locked_bal ?? balances.amountLocked ?? "0"),
            },
          });
        }
      } catch (err) {
        console.error("Failed to fetch live wallet:", err);
      }
    },
  };
});
