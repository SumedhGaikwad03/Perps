import axios from "axios";
import { safeDecimal } from "common/decimal";
import type { CandleBar, CandleInterval, TradeFill } from "../types";

export function resolveApiBaseUrl(
  configured: string | undefined = import.meta.env.VITE_API_URL,
  isProd = Boolean(import.meta.env.PROD),
): string {
  const trimmed = configured?.trim();
  if (trimmed) return trimmed;
  // Same-origin /api/v1 works behind a single reverse proxy (Caddy/Nginx) without build-time host hardcoding.
  return isProd ? "/api/v1" : "http://localhost:3000/api/v1";
}

const API_BASE_URL = resolveApiBaseUrl();

interface AuthInterceptorConfig {
  getToken: () => string | null;
  onUnauthorized: () => void;
}

let authHandlers: AuthInterceptorConfig | null = null;

// register token & 401/403 logout callbacks from auth store without circular imports
export function configureAuthInterceptor(config: AuthInterceptorConfig): void {
  authHandlers = config;
}

export function getApiErrorMessage(err: unknown, fallback: string): string {
  if (axios.isAxiosError<{ message?: string; error?: string }>(err)) {
    return (
      err.response?.data?.message ||
      err.response?.data?.error ||
      err.message ||
      fallback
    );
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

// API client pointing to backend server
export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    "Content-Type": "application/json",
  },
  timeout: 10000,
});

// Attach JWT token automatically to protected requests
api.interceptors.request.use((config) => {
  const token =
    authHandlers?.getToken() ??
    (typeof localStorage !== "undefined"
      ? localStorage.getItem("perps_token")
      : null);
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Automatically log out stale/deleted user sessions on 401/403 (excluding admin token and auth login routes)
api.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const url = String(error.config?.url || "");
      const isExcludedRoute =
        url.includes("/admin/market") ||
        url.includes("/signin") ||
        url.includes("/signup");
      if ((status === 401 || status === 403) && !isExcludedRoute) {
        authHandlers?.onUnauthorized();
      }
    }
    return Promise.reject(error);
  },
);

export const authService = {
  signup: async (username: string, password: string) => {
    const res = await api.post("/signup", { username, password });
    return res.data;
  },
  signin: async (username: string, password: string) => {
    const res = await api.post("/signin", { username, password });
    return res.data;
  },
  demoLogin: async (): Promise<{
    id: string;
    username: string;
    token: string;
    initialMargin: string;
  }> => {
    const res = await api.post("/demo-login");
    return res.data;
  },
  me: async () => {
    const res = await api.get<{ id: string; username: string }>("/me");
    return res.data;
  },
};

export const marketService = {
  getMarkets: async () => {
    const res = await api.get("/markets");
    return res.data?.data || res.data;
  },
  getDepth: async (marketId: string) => {
    const res = await api.get(
      `/market/depth?marketId=${encodeURIComponent(marketId)}`,
    );
    return res.data?.data || res.data;
  },
  getCandles: async (
    marketId: string,
    interval: CandleInterval = "1m",
    limit = 300,
  ): Promise<CandleBar[]> => {
    const res = await api.get(
      `/market/candles?marketId=${encodeURIComponent(marketId)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
    );
    const data = res.data?.data ?? res.data;
    return Array.isArray(data) ? data : [];
  },
  getRecentTrades: async (
    marketId: string,
    limit = 50,
  ): Promise<TradeFill[]> => {
    const res = await api.get(
      `/market/trades?marketId=${encodeURIComponent(marketId)}&limit=${limit}`,
    );
    const data = res.data?.data ?? res.data;
    return Array.isArray(data) ? data : [];
  },
  // fetch the live exchange insurance fund balance for the dashboard banner bro
  getInsuranceFund: async () => {
    const res = await api.get("/insurance-fund");
    return res.data?.data || res.data;
  },
  createMarket: async (
    data: {
      symbol: string;
      slug: string;
      baseToken: "BTC" | "SOL" | "ETH";
      imgUrl?: string;
      tickSize?: string;
      stepSize?: string;
    },
    adminToken: string,
  ) => {
    const res = await api.post("/admin/market", data, {
      headers: {
        admin_secret: adminToken,
        "x-admin-token": adminToken,
      },
    });
    return res.data;
  },
};

export const orderService = {
  placeOrder: async (data: {
    price?: string;
    qty: string;
    side: "BID" | "ASK";
    marketId: string;
    orderType?: "LIMIT" | "MARKET";
    leverage?: string;
    timeInForce?: "GTC" | "FOK" | "IOC";
    reduceOnly?: boolean;
  }) => {
    const payload: {
      orderType: "LIMIT" | "MARKET";
      leverage: string;
      timeInForce: "GTC" | "FOK" | "IOC";
      reduceOnly: boolean;
      marketId: string;
      side: "BID" | "ASK";
      qty: string;
      price?: string;
    } = {
      orderType: data.orderType || "LIMIT",
      leverage: data.leverage || "5",
      timeInForce: data.timeInForce || "GTC",
      reduceOnly: data.reduceOnly || false,
      marketId: data.marketId,
      side: data.side,
      qty: data.qty,
    };
    const dPrice = safeDecimal(data.price);
    if (data.orderType === "LIMIT" || dPrice?.gt(0)) {
      payload.price = data.price;
    }
    const res = await api.post("/order", payload);
    return res.data;
  },
  cancelOrder: async (
    orderId: string,
    marketId: string,
    side: "BID" | "ASK",
  ) => {
    const res = await api.delete(`/order/${orderId}`, {
      data: { marketId, side },
    });
    return res.data;
  },
  exitPosition: async (marketId: string, qty: string) => {
    const res = await api.post("/exitPosition", { marketId, qty });
    return res.data;
  },
};

export const walletService = {
  deposit: async (amount: string) => {
    const res = await api.post("/onRamp", { amount });
    return res.data;
  },
  withdraw: async (amount: string) => {
    const res = await api.post("/offRamp", { amount });
    return res.data;
  },
};

export const userService = {
  getLiveState: async () => {
    const res = await api.get("/user/live");
    return res.data;
  },
  getTradeHistory: async () => {
    const res = await api.get("/user/tradeHistory");
    return res.data;
  },
};
