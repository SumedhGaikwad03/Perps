import axios from "axios";
import { getErrorMessage } from "common";
import {
	type BotLiveState,
	type ExchangeClient,
	roundToIncrement,
} from "./client";
import { MM_CONFIG } from "./config";

interface ActiveQuote {
	id: string;
	price: string;
	qty: string;
}

interface QuoteTask {
	level: number;
	side: "BID" | "ASK";
	targetPrice: string;
	targetQty: string;
	oldQuote?: ActiveQuote;
}

export class MarketMakerBot {
	private lastQuotePrice = 0;
	private lastQuoteTime = 0;
	private lastReconcileTime = 0;
	private isProcessing = false;

	// Track active resting orders per level (1..N) so the order book stays populated
	private activeBids = new Map<number, ActiveQuote>();
	private activeAsks = new Map<number, ActiveQuote>();

	constructor(
		private client: ExchangeClient,
		public marketId: string,
		public symbol: string,
		public baseToken: string,
		public tickSize = "1",
		public stepSize = "0.001",
		private baseQty = 0.15,
	) {}

	// Reactively clear filled or cancelled resting quotes in RAM from WS pub:user events
	onOrderClosed(orderId: string): void {
		for (const [level, quote] of this.activeBids.entries()) {
			if (quote.id === orderId) {
				this.activeBids.delete(level);
				return;
			}
		}
		for (const [level, quote] of this.activeAsks.entries()) {
			if (quote.id === orderId) {
				this.activeAsks.delete(level);
				return;
			}
		}
	}

	// Expose active quote counts for testing/inspection without mutating internal maps
	getActiveQuoteCounts(): { bids: number; asks: number } {
		return { bids: this.activeBids.size, asks: this.activeAsks.size };
	}

	async onMarkPriceUpdate(markPrice: number): Promise<void> {
		if (this.isProcessing || markPrice <= 0) return;

		const now = Date.now();
		const drift =
			Math.abs(markPrice - this.lastQuotePrice) / (this.lastQuotePrice || 1);
		const timeSinceLastQuote = now - this.lastQuoteTime;

		if (
			this.lastQuotePrice > 0 &&
			drift < MM_CONFIG.requoteDriftThreshold &&
			timeSinceLastQuote < MM_CONFIG.requoteIntervalMs
		) {
			return;
		}

		this.isProcessing = true;

		try {
			const live = await this.selfHeal();
			await this.refreshQuotes(markPrice, live);
			this.lastQuotePrice = markPrice;
			this.lastQuoteTime = now;
		} catch (err: unknown) {
			const detail = axios.isAxiosError(err)
				? err.response?.data || err.message
				: getErrorMessage(err);
			console.log(`[MM ${this.symbol}] Error updating quotes:`, detail);
		} finally {
			this.isProcessing = false;
		}
	}

	// Check collateral AND inventory skew independently on a shared throttled /user/live snapshot
	private async selfHeal(): Promise<BotLiveState | undefined> {
		let live: BotLiveState | undefined;
		try {
			live = await this.client.getLiveState(MM_CONFIG.healthCheckIntervalMs);
		} catch (err: unknown) {
			console.warn(
				`[MM ${this.symbol}] Health check failed:`,
				getErrorMessage(err),
			);
			return undefined;
		}
		if (!live) return undefined;

		const avail = Number.parseFloat(live.balances?.available_bal || "0");
		if (avail < MM_CONFIG.minAvailableBalances) {
			console.log(
				`[MM Health] Collateral low ($${avail.toFixed(2)}). Auto-refilling $${MM_CONFIG.refillAmount}...`,
			);
			await this.client
				.onRamp(MM_CONFIG.refillAmount)
				.catch((err) =>
					console.warn(
						`[MM ${this.symbol}] Refill failed:`,
						getErrorMessage(err),
					),
				);
		}

		const positions = live.postions || live.positions || [];
		const myPos = positions.find((p) => p.marketId === this.marketId);
		if (myPos) {
			const size = Math.abs(Number.parseFloat(myPos.qty || "0"));
			if (size > MM_CONFIG.maxInventoryQty) {
				console.log(
					`[MM Inventory] Skew too large (${size} ${this.baseToken}). Flattening position...`,
				);
				await this.client
					.exitPosition(this.marketId, size.toString())
					.catch((err) =>
						console.warn(
							`[MM ${this.symbol}] Inventory exit failed:`,
							getErrorMessage(err),
						),
					);
			}
		}

		return live;
	}

	// Reconcile stale local quotes every 60s using live.openOrders, then post-then-cancel drifted levels
	private async refreshQuotes(
		centerPrice: number,
		cachedLive?: BotLiveState,
	): Promise<void> {
		const now = Date.now();

		if (now - this.lastReconcileTime >= MM_CONFIG.reconcileIntervalMs) {
			let live = cachedLive;
			if (!live) {
				try {
					live = await this.client.getLiveState();
				} catch (err: unknown) {
					console.warn(
						`[MM ${this.symbol}] Open-order reconcile failed:`,
						getErrorMessage(err),
					);
				}
			}

			if (live?.openOrders) {
				const openOrderIds = new Set<string>();
				for (const order of live.openOrders) {
					if (order.marketId === this.marketId) {
						openOrderIds.add(order.orderId);
					}
				}
				this.lastReconcileTime = now;

				for (const [level, quote] of this.activeBids.entries()) {
					if (!openOrderIds.has(quote.id)) {
						this.activeBids.delete(level);
					}
				}
				for (const [level, quote] of this.activeAsks.entries()) {
					if (!openOrderIds.has(quote.id)) {
						this.activeAsks.delete(level);
					}
				}
			}
		}

		const tasks: QuoteTask[] = [];

		for (let i = 1; i <= MM_CONFIG.levels; i++) {
			const offset =
				MM_CONFIG.baseSpreadPercent / 2 + (i - 1) * MM_CONFIG.levelSpacing;
			const targetBidPrice = roundToIncrement(
				centerPrice * (1 - offset),
				this.tickSize,
				1,
			);
			const targetAskPrice = roundToIncrement(
				centerPrice * (1 + offset),
				this.tickSize,
				1,
			);
			const targetQty = roundToIncrement(
				this.baseQty * 1.25 ** (i - 1),
				this.stepSize,
				0.001,
			);

			const currentBid = this.activeBids.get(i);
			if (!currentBid || currentBid.price !== targetBidPrice) {
				tasks.push({
					level: i,
					side: "BID",
					targetPrice: targetBidPrice,
					targetQty,
					oldQuote: currentBid,
				});
			}

			const currentAsk = this.activeAsks.get(i);
			if (!currentAsk || currentAsk.price !== targetAskPrice) {
				tasks.push({
					level: i,
					side: "ASK",
					targetPrice: targetAskPrice,
					targetQty,
					oldQuote: currentAsk,
				});
			}
		}

		if (tasks.length === 0) return;

		// Cancel the retreating side first when price moves so new quotes never self-trade against stale ones
		const movingUp =
			this.lastQuotePrice > 0 && centerPrice > this.lastQuotePrice;
		const movingDown =
			this.lastQuotePrice > 0 && centerPrice < this.lastQuotePrice;
		const preCancelSide: "BID" | "ASK" | null = movingUp
			? "ASK"
			: movingDown
				? "BID"
				: null;

		if (preCancelSide) {
			const activeMap =
				preCancelSide === "BID" ? this.activeBids : this.activeAsks;
			const preCancels: Promise<unknown>[] = [];
			for (const task of tasks) {
				if (task.side === preCancelSide && task.oldQuote) {
					const oldId = task.oldQuote.id;
					activeMap.delete(task.level);
					preCancels.push(
						this.client
							.cancelOrder(oldId, this.marketId, task.side)
							.catch((err) => {
								console.warn(
									`[MM ${this.symbol}] Failed to pre-cancel ${oldId}:`,
									getErrorMessage(err),
								);
							}),
					);
					task.oldQuote = undefined;
				}
			}
			if (preCancels.length > 0) {
				await Promise.all(preCancels);
			}
		}

		// Place replacement quotes in parallel so engine consumer.ts drains them in one batch
		const placementResults = await Promise.all(
			tasks.map((task) =>
				this.client
					.placeOrder({
						marketId: this.marketId,
						side: task.side,
						orderType: "LIMIT",
						price: task.targetPrice,
						qty: task.targetQty,
					})
					.catch((err) => {
						console.warn(
							`[MM ${this.symbol}] Place ${task.side} @ ${task.targetPrice} failed:`,
							getErrorMessage(err),
						);
						return null;
					}),
			),
		);

		const cancelPromises: Promise<unknown>[] = [];

		tasks.forEach((task, idx) => {
			const res = placementResults[idx];
			const orderId = res?.data?.orderId;
			if (!orderId) return;

			const activeMap = task.side === "BID" ? this.activeBids : this.activeAsks;
			const status = res.data.result?.status;
			if (status === "FILLED" || status === "CANCELLED") {
				// Quote executed/closed immediately on placement; do not record it as resting
				activeMap.delete(task.level);
			} else {
				activeMap.set(task.level, {
					id: orderId,
					price: task.targetPrice,
					qty: task.targetQty,
				});
			}

			if (task.oldQuote) {
				const oldId = task.oldQuote.id;
				cancelPromises.push(
					this.client
						.cancelOrder(oldId, this.marketId, task.side)
						.catch((err) => {
							console.warn(
								`[MM ${this.symbol}] Failed to cancel ${oldId}:`,
								getErrorMessage(err),
							);
						}),
				);
			}
		});

		if (cancelPromises.length > 0) {
			await Promise.all(cancelPromises);
		}
	}
}
