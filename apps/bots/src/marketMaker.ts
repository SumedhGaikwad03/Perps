import axios from "axios";
import { safeDecimal } from "common/decimal";
import { getErrorMessage } from "common/errors";
import type { orderSide } from "common/trading";
import {
	type BotLiveState,
	type ExchangeClient,
	roundToIncrement,
} from "./client";
import { MM_CONFIG } from "./config";

// minimal resting quote tracked per ladder level
export interface ActiveQuote {
	id: string;
	price: string;
}

// one planned level update (target order params plus optional old quote to cancel)
export interface QuoteTask {
	level: number;
	side: orderSide;
	targetPrice: string;
	targetQty: string;
	oldQuote?: ActiveQuote;
}

// pure ladder planner so price/size/side calculations can be tested directly without http mocks
export function buildQuoteTasks(params: {
	centerPrice: number;
	tickSize: string;
	stepSize: string;
	baseQty: number;
	activeBids: ReadonlyMap<number, ActiveQuote>;
	activeAsks: ReadonlyMap<number, ActiveQuote>;
	levels?: number;
	baseSpreadPercent?: number;
	levelSpacing?: number;
}): QuoteTask[] {
	const {
		centerPrice,
		tickSize,
		stepSize,
		baseQty,
		activeBids,
		activeAsks,
		levels = MM_CONFIG.levels,
		baseSpreadPercent = MM_CONFIG.baseSpreadPercent,
		levelSpacing = MM_CONFIG.levelSpacing,
	} = params;

	const tasks: QuoteTask[] = [];

	for (let level = 1; level <= levels; level++) {
		const offset = baseSpreadPercent / 2 + (level - 1) * levelSpacing;
		const targetBidPrice = roundToIncrement(
			centerPrice * (1 - offset) ,
			tickSize ,
			1 ,
		);
		const targetAskPrice = roundToIncrement(
			centerPrice * (1 + offset),
			tickSize,
			1,
		);
		const targetQty = roundToIncrement(
			baseQty * 1.25 ** (level - 1),
			stepSize,
			0.001,
		);

		const currentBid = activeBids.get(level);
		if (!currentBid || currentBid.price !== targetBidPrice) {
			tasks.push({
				level,
				side: "BID",
				targetPrice: targetBidPrice,
				targetQty,
				oldQuote: currentBid,
			});
		}

		const currentAsk = activeAsks.get(level);
		if (!currentAsk || currentAsk.price !== targetAskPrice) {
			tasks.push({
				level,
				side: "ASK",
				targetPrice: targetAskPrice,
				targetQty,
				oldQuote: currentAsk,
			});
		}
	}

	return tasks;
}

export class MarketMakerBot {
	// remember the last mark price we quoted at so we skip tiny noise under 6 bps
	private lastQuotePrice = 0;
	// timestamp of the last /user/live open-order sync so we reconcile every 60s
	private lastReconcileTime = 0;
	// simple lock so rapid ws mark ticks dont run overlapping quote updates
	private isProcessing = false;
	// store only the newest tick while busy so sharp moves still catch up right after
	private pendingPrice: number | null = null;
	// hold the active quote run promise so shutdown can wait for it to finish
	private inflightPromise: Promise<void> | null = null;

	// track active resting bid quotes per level (1..N) in RAM so both sides stay populated
	private activeBids = new Map<number, ActiveQuote>();
	// track active resting ask quotes per level (1..N) in RAM alongside bids
	private activeAsks = new Map<number, ActiveQuote>();

	constructor(
		// shared http client holding the bot jwt and throttled /user/live cache
		private client: ExchangeClient,
		public marketId: string,
		public symbol: string,
		public baseToken: string,
		public tickSize = "1",
		public stepSize = "0.001",
		// starting size at level 1 before scaling deeper levels by 1.25x
		private baseQty = 0.15,
	) {}

	// shared helper to delete matching quotes across both bid and ask maps without repeating loops
	private removeQuotesWhere(
		predicate: (quote: ActiveQuote) => boolean,
		// set true when removing one specific orderId so we stop right away instead of scanning everything
		stopOnFirst = false,
	): void {
		for (const activeMap of [this.activeBids, this.activeAsks]) {
			for (const [level, quote] of activeMap.entries()) {
				if (predicate(quote)) {
					activeMap.delete(level);
					if (stopOnFirst) return;
				}
			}
		}
	}

	// skip small 1-tick noise unless we have missing ladder levels or price moved >= 6 bps
	private shouldRequote(markPrice: number): boolean {
		const hasMissingLevels =
			this.activeBids.size < MM_CONFIG.levels ||
			this.activeAsks.size < MM_CONFIG.levels;
		if (this.lastQuotePrice <= 0 || hasMissingLevels) {
			return true;
		}
		const drift =
			Math.abs(markPrice - this.lastQuotePrice) / this.lastQuotePrice;
		return drift >= MM_CONFIG.requoteDriftThreshold;
	}

	// reactively drop filled or cancelled quotes from local RAM when WS notifies us
	onOrderClosed(orderId: string): void {
		this.removeQuotesWhere((quote) => quote.id === orderId, true);
	}

	// expose active quote counts for tests and monitoring without leaking internal maps
	getActiveQuoteCounts(): { bids: number; asks: number } {
		return { bids: this.activeBids.size, asks: this.activeAsks.size };
	}
	// wait until any active quote pass (and queued pendingPrice replay) finishes before shutdown
	async waitForIdle(): Promise<void> {
		while (this.inflightPromise) {
			await this.inflightPromise;
		}
	}

	// handles incoming ws mark-price ticks, prevents concurrent runs, and replays the newest queued tick
	async onMarkPriceUpdate(markPrice: number): Promise<void> {
		if (!Number.isFinite(markPrice) || markPrice <= 0) return;

		if (this.isProcessing) {
			// save only the latest tick while an async quote pass is running so sharp moves still catch up
			this.pendingPrice = markPrice;
			return;
		}

		if (!this.shouldRequote(markPrice)) {
			return;
		}

		this.isProcessing = true;

		const run = (async () => {
			try {
				const live = await this.selfHeal();
				await this.refreshQuotes(markPrice, live);
				this.lastQuotePrice = markPrice;
			} catch (err: unknown) {
				const detail = axios.isAxiosError(err)
					? err.response?.data || err.message
					: getErrorMessage(err);
				console.log(`[MM ${this.symbol}] Error updating quotes:`, detail);
			} finally {
				this.isProcessing = false;
				this.inflightPromise = null;
				const queuedPrice = this.pendingPrice;
				this.pendingPrice = null;
				if (queuedPrice !== null) {
					await this.onMarkPriceUpdate(queuedPrice);
				}
			}
		})();

		this.inflightPromise = run;
		await run;
	}

	// check balance health and flatten inventory skew on a shared throttled /user/live snapshot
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

		const availableDecimal = safeDecimal(live.balances?.available_bal ?? "0");
		const availableBalance = availableDecimal
			? availableDecimal.toNumber()
			: Number.NaN;
		if (
			Number.isFinite(availableBalance) &&
			availableBalance < MM_CONFIG.minAvailableBalances
		) {
			console.log(
				`[MM Health] Collateral low ($${availableBalance.toFixed(2)}). Auto-refilling $${MM_CONFIG.refillAmount}...`,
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
		const marketPosition = positions.find(
			(position) => position.marketId === this.marketId,
		);
		if (marketPosition) {
			const positionQtyDecimal = safeDecimal(marketPosition.qty || "0");
			const positionSize = positionQtyDecimal
				? positionQtyDecimal.abs().toNumber()
				: Number.NaN;
			if (
				Number.isFinite(positionSize) &&
				positionSize > MM_CONFIG.maxInventoryQty
			) {
				const snappedQty = roundToIncrement(
					positionQtyDecimal ? positionQtyDecimal.abs() : positionSize,
					this.stepSize,
					0.001,
				);
				if (safeDecimal(snappedQty)?.gt(0)) {
					console.log(
						`[MM Inventory] Skew too large (${snappedQty} ${this.baseToken}). Flattening position...`,
					);
					await this.client
						.exitPosition(this.marketId, snappedQty)
						.catch((err) =>
							console.warn(
								`[MM ${this.symbol}] Inventory exit failed:`,
								getErrorMessage(err),
							),
						);
				}
			}
		}

		return live;
	}

	// reconcile stale local quotes every 60s via live.openOrders, then place and swap drifted levels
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
				this.removeQuotesWhere((quote) => !openOrderIds.has(quote.id));
			}
		}

		const tasks = buildQuoteTasks({
			centerPrice,
			tickSize: this.tickSize,
			stepSize: this.stepSize,
			baseQty: this.baseQty,
			activeBids: this.activeBids,
			activeAsks: this.activeAsks,
		});

		if (tasks.length === 0) return;

		// cancel the retreating side first when price moves so new quotes never self-trade against stale ones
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

		// place replacement quotes in parallel so engine drains the whole ladder in one batch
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
				// quote crossed or closed right away; do not keep it in local resting maps
				activeMap.delete(task.level);
			} else {
				activeMap.set(task.level, {
					id: orderId,
					price: task.targetPrice,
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
