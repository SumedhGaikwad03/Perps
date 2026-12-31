import { safeDecimal } from "common/decimal";
import { getErrorMessage } from "common/errors";
import { type ExchangeClient, roundToIncrement } from "./client";
import { TAKER_CONFIG } from "./config";

export class TakerBot {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private burstTimer: ReturnType<typeof setTimeout> | null = null;
	private isRunning = false;
	private tradeCount = 0;
	private activeTrades = new Set<Promise<void>>();

	constructor(
		private client: ExchangeClient,
		public marketId: string,
		public symbol: string,
		public stepSize = "0.001",
	) {}

	start(): void {
		if (this.isRunning) return;
		this.isRunning = true;
		this.scheduleNext();
	}

	private trackTrade(promise: Promise<void>): Promise<void> {
		this.activeTrades.add(promise);
		return promise.finally(() => {
			this.activeTrades.delete(promise);
		});
	}

	async waitForIdle(): Promise<void> {
		if (this.activeTrades.size === 0) return;
		await Promise.allSettled([...this.activeTrades]);
	}

	private scheduleNext(): void {
		if (!this.isRunning) return;

		const delay = Math.floor(
			TAKER_CONFIG.minIntervalMs +
				Math.random() *
					(TAKER_CONFIG.maxIntervalMs - TAKER_CONFIG.minIntervalMs),
		);

		this.timer = setTimeout(async () => {
			if (!this.isRunning) return;
			await this.trackTrade(this.executeTrade());

			if (this.isRunning && Math.random() < TAKER_CONFIG.burstProbability) {
				if (this.burstTimer) clearTimeout(this.burstTimer);
				this.burstTimer = setTimeout(() => {
					this.burstTimer = null;
					if (this.isRunning) {
						void this.trackTrade(this.executeTrade());
					}
				}, 120);
			}

			this.scheduleNext();
		}, delay);
	}

	async executeTrade(): Promise<void> {
		try {
			this.tradeCount++;
			if (this.tradeCount % 25 === 0) {
				await this.selfHeal();
			}

			const side: "BID" | "ASK" = Math.random() > 0.48 ? "BID" : "ASK";
			const rawQty =
				TAKER_CONFIG.minQty +
				Math.random() * (TAKER_CONFIG.maxQty - TAKER_CONFIG.minQty);
			const qty = roundToIncrement(rawQty, this.stepSize, 0.001);
			const leverage = String(Math.floor(2 + Math.random() * 8));

			await this.client.placeOrder({
				marketId: this.marketId,
				side,
				orderType: "MARKET",
				qty,
				leverage,
			});

			console.log(
				`[Taker Flow] ${side.padEnd(4)} ${qty} ${this.symbol} @ ${leverage}x`,
			);
		} catch (err) {
			console.warn(
				`[TakerBot ${this.symbol}] Tick failed:`,
				getErrorMessage(err),
			);
		}
	}

	// check available balance safely so malformed strings never break the refill guard
	private async selfHeal(): Promise<void> {
		try {
			const live = await this.client.getLiveState(
				TAKER_CONFIG.healthCheckIntervalMs,
			);
			if (!live) return;
			const availableDecimal = safeDecimal(live.balances?.available_bal ?? "0");
			const availableBalance = availableDecimal
				? availableDecimal.toNumber()
				: Number.NaN;
			if (Number.isFinite(availableBalance) && availableBalance < 100_000) {
				await this.client.onRamp(1_000_000);
			}
		} catch (err) {
			console.warn(
				`[TakerBot ${this.symbol}] Self-heal check failed:`,
				getErrorMessage(err),
			);
		}
	}

	stop(): void {
		this.isRunning = false;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
	}
}
