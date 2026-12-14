// this is the file that has an multi level ladder that automatically refils collateral
// and makes sure there are no sudden drops of orders in the order book here

import axios from "axios";
import { getErrorMessage } from "common";
import { ExchangeClient } from "./client";
import { MM_CONFIG } from "./config";

// helper to round price to the exact ticksize of this market so engine does not throw error bro
function roundToTick(val: number, tickStr: string): string {
    const tick = parseFloat(tickStr) || 1;
    const rounded = Math.round(val / tick) * tick;
    const decimals = (tickStr.split(".")[1] || "").length;
    return rounded.toFixed(decimals);
}

// helper to round qty to the step size of this market 
function roundToStep(val: number, stepStr: string): string {
    const step = parseFloat(stepStr) || 0.001;
    const rounded = Math.round(val / step) * step;
    const decimals = (stepStr.split(".")[1] || "").length;
    return rounded.toFixed(decimals);
}

// shape of the active order resting at each level here
interface ActiveQuote {
    id: string;
    price: string;
    qty: string;
}

export class MarketMakerBot {
    private lastQuotePrice: number = 0;
    private lastQuoteTime: number = 0;
    private lastReconcileTime: number = 0;
    private isProcessing: boolean = false;

    // track active resting orders per level from 1 to N so we dont drop the book
    private activeBids: Map<number, ActiveQuote> = new Map();
    private activeAsks: Map<number, ActiveQuote> = new Map();

    constructor(
        // the client here is an axios instance 
        private client: ExchangeClient,
        public marketId: string,
        public symbol: string,
        public baseToken: string,
        public tickSize: string = "1",
        public stepSize: string = "0.001",
        private baseQty: number = 0.15
    ) {}

    // reactively clear filled or cancelled resting quotes in RAM from ws pub:user:bot_market_maker events bro
    onOrderClosed(orderId: string): void {
        for (const [level, quote] of this.activeBids.entries()) {
            if (quote.id === orderId) {
                // as any how there is just one order in that level so deleting the 
                // entire level makes sense to me 
                this.activeBids.delete(level);
            }
        }
        for (const [level, quote] of this.activeAsks.entries()) {
            if (quote.id === orderId) {
                this.activeAsks.delete(level);
            }
        }
    }

    // this is the main orchratoer that handles the execution for the two functions define below
    async onMarkPriceUpdate(markPrice: number) {
        if (this.isProcessing || markPrice <= 0) return;

        const now = Date.now();
        const drift = Math.abs(markPrice - this.lastQuotePrice) / (this.lastQuotePrice || 1);
        const timeSinceLastQuote = now - this.lastQuoteTime;

        // requote if price drifted or if interval passed so the book stays full
        if (this.lastQuotePrice > 0 && drift < MM_CONFIG.requoteDriftThreshold && timeSinceLastQuote < MM_CONFIG.requoteIntervalMs) {
            return;
        }

        this.isProcessing = true;

        try {
            // this is basically an collateral check collateral
            await this.selfHeal();
            await this.refreshQuotes(markPrice);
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

    // check if the current bot has enough money to support the order 
    private async selfHeal() {
        const live = await this.client.getLiveState();
        if (!live) return;

        const avail = parseFloat(live.balances?.available_bal || "0");

        if (avail < MM_CONFIG.minAvailableBalances) {
            console.log(`[MM Health] Collateral low ($${avail.toFixed(2)}). Auto-refilling $${MM_CONFIG.refillAmount}...`);
            await this.client.onRamp(MM_CONFIG.refillAmount).catch(() => {});

            const positions = live.postions || live.positions || [];
            const myPos = positions.find((p) => p.marketId === this.marketId);
            if (myPos) {
                const size = Math.abs(parseFloat(myPos.qty || "0"));
                if (size > MM_CONFIG.maxInventoryQty) {
                    console.log(`[MM Inventory] Skew too large (${size} ${this.baseToken}). Flattening position...`);
                    await this.client.exitPosition(this.marketId, size.toString()).catch(() => {});
                }
            }
        }
    }

    // job of this function is to refresh quotes using ws-tracked RAM state + 60s REST safety reconcile bro
    // post-then-cancel so the book never has sudden drops or looks blank to the user
    private async refreshQuotes(centerPrice: number) {
        const now = Date.now();

        // since ws ORDER_UPDATE already removes filled orders from activeBids/activeAsks in RAM,
        // only hit GET /user/openOrders once every 60s as a safety net against missed ws frames bro
        if (now - this.lastReconcileTime >= 60_000) {
            let openOrderIds = new Set<string>();
            try {
                const openOrders = await this.client.getOpenOrders();
                for (const o of openOrders) {
                    if (o.marketId === this.marketId) {
                        openOrderIds.add(o.orderId);
                    }
                }
                this.lastReconcileTime = now;
            } catch {
                for (const q of this.activeBids.values()) openOrderIds.add(q.id);
                for (const q of this.activeAsks.values()) openOrderIds.add(q.id);
            }

            // clean up any levels that got filled while disconnected so we can replenish them now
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

        // collect only the drifted/missing levels first so we can fire the whole batch in parallel bro
        type QuoteTask = {
            level: number;
            side: "BID" | "ASK";
            targetPrice: string;
            targetQty: string;
            oldQuote?: ActiveQuote;
        };

        const tasks: QuoteTask[] = [];

        for (let i = 1; i <= MM_CONFIG.levels; i++) {
            const offset = (MM_CONFIG.baseSpreadPercent / 2) + (i - 1) * MM_CONFIG.levelSpacing;
            const targetBidPrice = roundToTick(centerPrice * (1 - offset), this.tickSize);
            const targetAskPrice = roundToTick(centerPrice * (1 + offset), this.tickSize);
            const targetQty = roundToStep(this.baseQty * Math.pow(1.25, i - 1), this.stepSize);

            const currentBid = this.activeBids.get(i);
            // if the current level is already at target price then we just leave it bro no need to cancel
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

        // cancel the retreating side FIRST when price jumps past half-spread so new quotes never self-trade old ones bro
        const movingUp = this.lastQuotePrice > 0 && centerPrice > this.lastQuotePrice;
        const movingDown = this.lastQuotePrice > 0 && centerPrice < this.lastQuotePrice;
        const preCancelSide: "BID" | "ASK" | null = movingUp ? "ASK" : movingDown ? "BID" : null;

        const preCancels: Promise<unknown>[] = [];
        if (preCancelSide) {
            const activeMap = preCancelSide === "BID" ? this.activeBids : this.activeAsks;
            for (const task of tasks) {
                if (task.side === preCancelSide && task.oldQuote) {
                    activeMap.delete(task.level);
                    preCancels.push(
                        this.client
                            .cancelOrder(task.oldQuote.id, this.marketId, task.side)
                            .catch(() => {}),
                    );
                    task.oldQuote = undefined;
                }
            }
            if (preCancels.length > 0) {
                await Promise.all(preCancels);
            }
        }

        // place all replacement quotes in parallel so consumer.ts digests them in 1 COUNT:20 batch bro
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
                    .catch(() => null),
            ),
        );

        // cancel old displaced quotes in parallel only after their replacement order landed safely
        const cancelPromises: Promise<unknown>[] = [];

        tasks.forEach((task, idx) => {
            const res = placementResults[idx];
            if (!res?.data?.orderId) return;

            const activeMap = task.side === "BID" ? this.activeBids : this.activeAsks;
            activeMap.set(task.level, {
                id: res.data.orderId,
                price: task.targetPrice,
                qty: task.targetQty,
            });

            if (task.oldQuote) {
                cancelPromises.push(
                    this.client
                        .cancelOrder(task.oldQuote.id, this.marketId, task.side)
                        .catch(() => {}),
                );
            }
        });

        if (cancelPromises.length > 0) {
            await Promise.all(cancelPromises);
        }
    }
}
