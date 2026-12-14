import axios, { type AxiosInstance } from "axios";
import { API_BASE_URL } from "./config";

export interface BotMarket {
	id: string;
	symbol: string;
	baseToken: string;
	tickSize?: string;
	stepSize?: string;
}

export interface BotOpenOrder {
	orderId: string;
	marketId: string;
	side?: "BID" | "ASK";
	orderSide?: "BID" | "ASK";
	price: string;
	qty: string;
	status?: string;
}

export interface BotPosition {
	marketId: string;
	qty: string;
}

export interface BotLiveState {
	balances?: {
		available_bal?: string;
		locked_bal?: string;
	};
	postions?: BotPosition[];
	positions?: BotPosition[];
	openOrders?: BotOpenOrder[];
}

export interface PlaceOrderResponse {
	orderId?: string;
	result?: {
		status?: string;
	};
}

// Round a numeric price or quantity to the market's tickSize / stepSize decimal precision
export function roundToIncrement(
	val: number,
	incrementStr: string,
	fallbackIncrement: number,
): string {
	const parsed = Number.parseFloat(incrementStr);
	const increment =
		Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackIncrement;
	const rounded = Math.round(val / increment) * increment;
	const decimals = (incrementStr.split(".")[1] || "").length;
	return (Math.abs(rounded) === 0 ? 0 : rounded).toFixed(decimals);
}

export async function fetchActiveMarkets(): Promise<BotMarket[]> {
	const res = await axios.get<{ data?: BotMarket[] }>(
		`${API_BASE_URL}/markets`,
		{
			timeout: 8000,
		},
	);
	return res.data?.data ?? [];
}

export class ExchangeClient {
	public api: AxiosInstance;
	private cachedLiveState: {
		data: BotLiveState | undefined;
		fetchedAt: number;
	} | null = null;
	private inflightLiveState: Promise<BotLiveState | undefined> | null = null;
	private inflightOnRamp: Promise<unknown> | null = null;

	constructor(
		public token: string,
		public userId: string,
	) {
		this.api = axios.create({
			baseURL: API_BASE_URL,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${token}`,
				token,
			},
			timeout: 8000,
		});
	}

	async placeOrder(params: {
		marketId: string;
		side: "BID" | "ASK";
		orderType: "LIMIT" | "MARKET";
		price?: string;
		qty: string;
		leverage?: string;
		reduceOnly?: boolean;
		timeInForce?: "GTC" | "IOC" | "FOK";
	}) {
		return this.api.post<PlaceOrderResponse>("/order", {
			...params,
			leverage: params.leverage || "10",
			timeInForce: params.timeInForce || "GTC",
			reduceOnly: params.reduceOnly || false,
		});
	}

	async cancelOrder(orderId: string, marketId: string, side: "BID" | "ASK") {
		return this.api.delete(`/order/${orderId}`, {
			data: { marketId, side },
		});
	}

	// Deduplicate concurrent /user/live polls and reuse recent snapshots across markets sharing one bot account
	async getLiveState(maxAgeMs = 0): Promise<BotLiveState | undefined> {
		if (
			maxAgeMs > 0 &&
			this.cachedLiveState &&
			Date.now() - this.cachedLiveState.fetchedAt < maxAgeMs
		) {
			return this.cachedLiveState.data;
		}

		if (this.inflightLiveState) {
			return this.inflightLiveState;
		}

		this.inflightLiveState = this.api
			.get<{ data?: BotLiveState }>("/user/live")
			.then((res) => {
				const data = res.data?.data;
				this.cachedLiveState = { data, fetchedAt: Date.now() };
				return data;
			})
			.finally(() => {
				this.inflightLiveState = null;
			});

		return this.inflightLiveState;
	}

	async onRamp(amount: number) {
		if (this.inflightOnRamp) {
			return this.inflightOnRamp;
		}
		this.inflightOnRamp = this.api
			.post("/onRamp", { amount })
			.then((res) => {
				this.cachedLiveState = null;
				return res;
			})
			.finally(() => {
				this.inflightOnRamp = null;
			});
		return this.inflightOnRamp;
	}

	async exitPosition(marketId: string, qty: string) {
		const res = await this.api.post("/exitPosition", { marketId, qty });
		this.cachedLiveState = null;
		return res;
	}
}
