import axios, { type AxiosInstance } from "axios";
import { Decimal, safeDecimal } from "common/decimal";
import type { OrderType, TimeInForce, orderSide } from "common/trading";
import type {
	UserBalanceSnapshot,
	UserOpenOrderSnapshot,
	UserPositionSnapshot,
} from "common/ws";
import { API_BASE_URL } from "./config";

export interface BotMarket {
	id: string;
	symbol: string;
	baseToken: string;
	tickSize?: string;
	stepSize?: string;
}

export type BotOpenOrder = Pick<
	UserOpenOrderSnapshot,
	"orderId" | "marketId" | "side" | "orderSide" | "qty" | "status"
> & {
	price: string;
};

export type BotPosition = Pick<UserPositionSnapshot, "marketId" | "qty">;

export interface BotLiveState {
	balances?: Partial<UserBalanceSnapshot>;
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

// round prices and quantities using Decimal so increments like "1e-4" keep exact precision
export function roundToIncrement(
	val: Decimal.Value,
	incrementStr: string,
	fallbackIncrement: Decimal.Value,
): string {
	const parsedIncrement = safeDecimal(incrementStr);
	const fallbackDecimal = safeDecimal(fallbackIncrement);
	const stepIncrement = parsedIncrement?.gt(0)
		? parsedIncrement
		: fallbackDecimal?.gt(0)
			? fallbackDecimal
			: new Decimal(1);
	const decimals = stepIncrement.decimalPlaces();

	const inputDecimal = safeDecimal(val);
	if (!inputDecimal) {
		return new Decimal(0).toFixed(decimals);
	}
	const roundedDecimal = inputDecimal
		.div(stepIncrement)
		.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
		.times(stepIncrement);

	return (roundedDecimal.isZero() ? new Decimal(0) : roundedDecimal).toFixed(
		decimals,
	);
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

	constructor(public token: string) {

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
		side: orderSide;
		orderType: OrderType;
		price?: string;
		qty: string;
		leverage?: string;
		reduceOnly?: boolean;
		timeInForce?: TimeInForce;
	}) {
		// clear live cache whenever an order mutates account state so maxAgeMs stays fresh
		this.cachedLiveState = null;
		try {

			return await this.api.post<PlaceOrderResponse>("/order", {
				...params,
				leverage: params.leverage || "10" ,
				timeInForce: params.timeInForce || "GTC" ,
				reduceOnly: params.reduceOnly || false ,

			});
		} 
		finally {

			this.cachedLiveState = null;

		}
	}

	async cancelOrder(orderId: string, marketId: string, side: orderSide) {
		this.cachedLiveState = null;
		try {
			return await this.api.delete(`/order/${orderId}`, {
				data: { marketId, side },
			});
		} finally {
			this.cachedLiveState = null;
		}
	}

	// deduplicate concurrent /user/live polls and share recent snapshots across markets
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
