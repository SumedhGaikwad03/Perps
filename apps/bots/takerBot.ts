// this taker file is used to take liqudity away from the exchage with rapid and realistic flow
// this exchage clent is an http rest api that talk to the client
import { ExchangeClient } from "./client";
import { TAKER_CONFIG } from "./config";

export class TakerBot {
    private timer: NodeJS.Timeout | null = null;
    private isRunning: boolean = false;
    private tradeCount: number = 0;

    constructor(
        private client: ExchangeClient,
        public marketId: string,
        public symbol: string,
        public stepSize: string = "0.001"
    ) {}

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.scheduleNext();
    }

    private scheduleNext() {
        if (!this.isRunning) return;

        // using dynamic random delay between min and max interval so it does not feel robotic
        const delay = Math.floor(
            TAKER_CONFIG.minIntervalMs +
            Math.random() * (TAKER_CONFIG.maxIntervalMs - TAKER_CONFIG.minIntervalMs)
        );

        this.timer = setTimeout(async () => {
            await this.executeTrade();

            // burst mode as in quick follow up order so it feels like real market momentum
            if (this.isRunning && Math.random() < TAKER_CONFIG.burstProbability) {
                setTimeout(() => {
                    if (this.isRunning) this.executeTrade();
                }, 120);
            }

            this.scheduleNext();
        }, delay);
    }

    // this is where the taker actually places the market order
    private async executeTrade() {
        try {
            // periodic collateral check so the taker never runs out of money bro
            this.tradeCount++;
            if (this.tradeCount % 25 === 0) {
                await this.selfHeal();
            }

            // purely random side and random qty between min and max
            const side: "BID" | "ASK" = Math.random() > 0.48 ? "BID" : "ASK";
            const rawQty = TAKER_CONFIG.minQty + Math.random() * (TAKER_CONFIG.maxQty - TAKER_CONFIG.minQty);
            const step = parseFloat(this.stepSize) || 0.001;
            const decimals = (this.stepSize.split(".")[1] || "").length;
            const qty = (Math.round(rawQty / step) * step).toFixed(decimals);

            // mix different leverages between 2x and 10x for variety
            const leverage = String(Math.floor(2 + Math.random() * 8));

            // place the market order now
            await this.client.placeOrder({
                marketId: this.marketId,
                side,
                orderType: "MARKET",
                qty,
                leverage,
            });

            console.log(`[Taker Flow] ${side.padEnd(4)} ${qty} ${this.symbol} @ ${leverage}x`);
        } catch (err) {
            console.warn(
              `[TakerBot ${this.symbol}] Tick failed:`,
              err instanceof Error ? err.message : err,
            );
        }
    }

    // top up money if balance drops below threshold so taker stays alive
    private async selfHeal() {
        try {
            const live = await this.client.getLiveState();
            if (!live) return;
            const avail = parseFloat(live.balances?.available_bal || "0");
            if (avail < 100_000) {
                await this.client.onRamp(1_000_000);
            }
        } catch (err) {
            console.warn(
              `[TakerBot ${this.symbol}] Self-heal check failed:`,
              err instanceof Error ? err.message : err,
            );
        }
    }

    // clean stop for the timer
    stop() {
        this.isRunning = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
}