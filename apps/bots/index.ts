import { getErrorMessage } from "common/errors";
import {
	isControlMessage,
	isMarkPriceMessage,
	isUserMessage,
	type WsClientMessage,
	type WsServerMessage,
	wsChannels,
} from "common/ws";
import {
	type BotMarket,
	ExchangeClient,
	fetchActiveMarkets,
} from "./src/client";
import { getBotTokens, MM_USER_ID, WS_URL } from "./src/config";
import { MarketMakerBot } from "./src/marketMaker";
import { TakerBot } from "./src/takerBot";

async function main() {
	console.log("==========================================");
	console.log("Starting Trading Bots ");
	console.log("==========================================");

	const { mmToken, takerToken } = getBotTokens();
	const mmClient = new ExchangeClient(mmToken);
	const takerClient = new ExchangeClient(takerToken);

	let markets: BotMarket[] = [];
	try {
		markets = await fetchActiveMarkets();
		console.log(`Found ${markets.length} active markets`);
	} catch (err) {
		console.error("Failed to fetch markets:", getErrorMessage(err));
		process.exit(1);
	} 

	if (markets.length === 0) {
		console.log("No markets found in database, exiting.");
		process.exit(0);
	}

	// map baseToken -> MarketMakerBot[] so markets sharing one base token all get mark updates
	const mmBotsByToken = new Map<string, MarketMakerBot[]>();
	const allMmBots: MarketMakerBot[] = [];
	const takerBots: TakerBot[] = [];

	// this gives an marketMakerBot for each market here 
	for (const market of markets) {
		const marketMaker = new MarketMakerBot(
			mmClient,
			market.id,
			market.symbol,
			market.baseToken,
			market.tickSize || "1",
			market.stepSize || "0.001",
		);
		const tokenKey = market.baseToken.toUpperCase();
		const marketMakers = mmBotsByToken.get(tokenKey) ?? [];
		marketMakers.push(marketMaker);
		mmBotsByToken.set(tokenKey, marketMakers);
		allMmBots.push(marketMaker);

		const takerBot = new TakerBot(
			takerClient,
			market.id,
			market.symbol,
			market.stepSize || "0.001",
		);
		takerBots.push(takerBot);

		console.log(`[Bot Manager] Registered MM and Taker for ${market.symbol}`);
	}

	let activeWs: WebSocket | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let takerStartTimer: ReturnType<typeof setTimeout> | null = null;
	let takersStarted = false;
	let shuttingDown = false;

	function connectWebSocket() {
		if (shuttingDown) return;

		// pass MM token on handshake so ws gateway routes pub:user:bot_market_maker fills here
		const ws = new WebSocket(`${WS_URL}?token=${mmToken}`);
		activeWs = ws;

		ws.onopen = () => {
			if (shuttingDown || activeWs !== ws || ws.readyState !== 1) return;
			console.log("[BOT Manager] Connected to Ws Gateway");

			const channels = [
				...new Set(markets.map((market) => wsChannels.markPrice(market.baseToken))),
			];
			const subscribeMsg: WsClientMessage = { action: "subscribe", channels };
			ws.send(JSON.stringify(subscribeMsg));

			if (!takersStarted) {
				takersStarted = true;
				takerStartTimer = setTimeout(() => {
					takerStartTimer = null;
					if (shuttingDown) return;
					console.log("Bot manager starting Taker Bots");
					for (const taker of takerBots) {
						taker.start();
					}
				}, 3000);
			}
		};

		ws.onmessage = (event) => {
			let msg: WsServerMessage;
			try {
				msg = JSON.parse(String(event.data)) as WsServerMessage;
			} catch (err) {
				console.warn(
					"[BOT Manager] Malformed WS message:",
					getErrorMessage(err),
				);
				return;
			}

			if (isControlMessage(msg)) return;

			if (isUserMessage(msg) && msg.channel === MM_USER_ID) {
				const { data } = msg;
				if (
					data.eventType === "ORDER_CANCELLED" ||
					(data.eventType === "ORDER_UPDATE" &&
						(data.status === "FILLED" || data.status === "CANCELLED"))
				) {
					if (data.orderId) {
						for (const bot of allMmBots) {
							bot.onOrderClosed(data.orderId);
						}
					}
				}
				return;
			}

			if (isMarkPriceMessage(msg)) {
				const token = msg.channel.replace("markPrice:", "").toUpperCase();
				const price = Number.parseFloat(msg.data.markPrice || "0");
				const bots = mmBotsByToken.get(token);
				if (Number.isFinite(price) && price > 0 && bots) {
					for (const bot of bots) {
						void bot.onMarkPriceUpdate(price);
					}
				}
			}
		};

		ws.onerror = () => {
			if (!shuttingDown) {
				console.error("[WS Gateway Error]: WebSocket connection error");
			}
		};

		ws.onclose = () => {
			if (activeWs === ws) {
				activeWs = null;
			}
			if (shuttingDown) return;
			console.log("[WS Gateway] Disconnected. Reconnecting in 3 seconds...");
			reconnectTimer = setTimeout(() => {
				reconnectTimer = null;
				connectWebSocket();
			}, 3000);
		};
	}

	connectWebSocket();

	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log("\n[Bot Manager] Shutting down bots cleanly...");
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
		if (takerStartTimer) {
			clearTimeout(takerStartTimer);
			takerStartTimer = null;
		}
		for (const taker of takerBots) {
			taker.stop();
		}
		activeWs?.close();

		// give active quote/order requests a brief window to finish before exiting
		await Promise.race([
			Promise.allSettled([
				...allMmBots.map((marketMaker) => marketMaker.waitForIdle()),
				...takerBots.map((taker) => taker.waitForIdle()),
			]),
			Bun.sleep(1500),
		]);

		process.exit(0);
	};

	process.on("SIGINT", () => {
		void shutdown();
	});
	process.on("SIGTERM", () => {
		void shutdown();
	});
}

main().catch((err) => {
	console.error("[Bot Manager] Fatal error:", getErrorMessage(err));
	process.exit(1);
});
