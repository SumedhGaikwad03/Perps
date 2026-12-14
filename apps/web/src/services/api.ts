import axios from "axios";

const API_BASE_URL =
  import.meta.env.VITE_API_URL || "http://localhost:3000/api/v1";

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
  const token = localStorage.getItem("perps_token");
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
    config.headers.token = token;
  }
  return config;
});

export const authService = {
  signup: async (username: string, password: string) => {
    const res = await api.post("/signup", { username, password });
    return res.data;
  },
  signin: async (username: string, password: string) => {
    const res = await api.post("/signin", { username, password });
    return res.data;
  },
};

export const marketService = {
  getMarkets: async () => {
    const res = await api.get("/markets");
    return res.data?.data || res.data;
  },
  getDepth: async (marketId: string) => {
    const res = await api.get(`/market/depth?marketId=${marketId}`);
    return res.data?.data || res.data;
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
    adminToken: string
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
    if (data.orderType === "LIMIT" || (data.price && Number(data.price) > 0)) {
      payload.price = data.price;
    }
    const res = await api.post("/order", payload);
    return res.data;
  },
  cancelOrder: async (orderId: string, marketId: string, side: "BID" | "ASK") => {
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
