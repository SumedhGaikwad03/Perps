// this is the file that has an multi level ladder that automatically refils collateral
// and makes sure there are no sudden drops of orders in the order book here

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
        } catch (err: any) {
            console.log(`[MM ${this.symbol}] Error updating quotes:`, err?.response?.data || err?.message || err);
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
            const myPos = positions.find((p: any) => p.marketId === this.marketId);
            if (myPos) {
                const size = Math.abs(parseFloat(myPos.qty || "0"));
                if (size > MM_CONFIG.maxInventoryQty) {
                    console.log(`[MM Inventory] Skew too large (${size} ${this.baseToken}). Flattening position...`);
                    await this.client.exitPosition(this.marketId, size.toString()).catch(() => {});
                }
            }
        }
    }

    // job of this function is to refresh quotes in an ordered sequential fashion
    // post-then-cancel so the book never has sudden drops or looks blank to the user
    private async refreshQuotes(centerPrice: number) {
        // check which orders are still open so we know which level got eaten by taker
        let openOrderIds = new Set<string>();
        try {
            const openOrders = await this.client.getOpenOrders();
            for (const o of openOrders) {
                if (o.marketId === this.marketId) {
                    openOrderIds.add(o.orderId);
                }
            }
        } catch {
            for (const q of this.activeBids.values()) openOrderIds.add(q.id);
            for (const q of this.activeAsks.values()) openOrderIds.add(q.id);
        }

        // clean up the levels that got filled so we can replenish them now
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

        // collect all cancels & new ladder orders across levels 1..N so we send 1 batch request instead of 28 bro
        const cancels: Array<{ orderId: string; side: "BID" | "ASK" }> = [];
        const orders: Array<{
            side: "BID" | "ASK";
            price: string;
            qty: string;
            leverage: string;
        }> = [];
        // track which level each queued order belongs to so we update activeBids/activeAsks cleanly from the response
        const pendingMeta: Array<{
            level: number;
            side: "BID" | "ASK";
            price: string;
            qty: string;
        }> = [];

        for (let i = 1; i <= MM_CONFIG.levels; i++) {
            // the offset is the distance form the fair price
            const offset = (MM_CONFIG.baseSpreadPercent / 2) + (i - 1) * MM_CONFIG.levelSpacing;
            const targetBidPrice = roundToTick(centerPrice * (1 - offset), this.tickSize);
            const targetAskPrice = roundToTick(centerPrice * (1 + offset), this.tickSize);
            const targetQty = roundToStep(this.baseQty * Math.pow(1.25, i - 1), this.stepSize);

            const currentBid = this.activeBids.get(i);
            if (!currentBid || currentBid.price !== targetBidPrice) {
                if (currentBid) {
                    cancels.push({ orderId: currentBid.id, side: "BID" });
                    this.activeBids.delete(i);
                }
                orders.push({ side: "BID", price: targetBidPrice, qty: targetQty, leverage: "10" });
                pendingMeta.push({ level: i, side: "BID", price: targetBidPrice, qty: targetQty });
            }

            const currentAsk = this.activeAsks.get(i);
            if (!currentAsk || currentAsk.price !== targetAskPrice) {
                if (currentAsk) {
                    cancels.push({ orderId: currentAsk.id, side: "ASK" });
                    this.activeAsks.delete(i);
                }
                orders.push({ side: "ASK", price: targetAskPrice, qty: targetQty, leverage: "10" });
                pendingMeta.push({ level: i, side: "ASK", price: targetAskPrice, qty: targetQty });
            }
        }

        if (cancels.length === 0 && orders.length === 0) return;

        // 1 http call -> 1 redis engine message -> atomic book swap bro
        const res = await this.client.batchQuotes({
            marketId: this.marketId,
            cancels,
            orders,
        });

        const placed: Array<{
            orderId: string;
            side: "BID" | "ASK";
            price: string;
            qty: string;
            status: string;
        }> = res.data?.data?.placedOrders || [];

        for (const p of placed) {
            // only track resting GTC orders (skip orders that filled immediately against the spread)
            if (p.status === "FILLED" || p.status === "CANCELLED") continue;
            const meta = pendingMeta.find((m) => m.side === p.side && m.price === p.price);
            if (!meta) continue;

            const quote = { id: p.orderId, price: p.price, qty: p.qty };
            if (p.side === "BID") {
                this.activeBids.set(meta.level, quote);
            } else {
                this.activeAsks.set(meta.level, quote);
            }
        }
    }
}
