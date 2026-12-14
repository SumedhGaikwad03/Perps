import {
	getErrorMessage,
	isControlMessage,
	isMarkPriceMessage,
	isUserMessage,
	type WsClientMessage,
	type WsServerMessage,
	wsChannels,
} from "common";
import { type BotMarket, ExchangeClient, fetchActiveMarkets } from "./client";
import { getBotTokens, MM_USER_ID, TAKER_USER_ID, WS_URL } from "./config";
import { MarketMakerBot } from "./marketMaker";
import { TakerBot } from "./takerBot";

async function main() {
	console.log("==========================================");
	console.log("Starting Trading Bots ");
	console.log("==========================================");

	const { mmToken, takerToken } = getBotTokens();
	const mmClient = new ExchangeClient(mmToken, MM_USER_ID);
	const takerClient = new ExchangeClient(takerToken, TAKER_USER_ID);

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

	// Map baseToken -> MarketMakerBot[] so multiple markets sharing a baseToken all receive mark price updates
	const mmBotsByToken = new Map<string, MarketMakerBot[]>();
	const allMmBots: MarketMakerBot[] = [];
	const takerBots: TakerBot[] = [];

	for (const m of markets) {
		const mm = new MarketMakerBot(
			mmClient,
			m.id,
			m.symbol,
			m.baseToken,
			m.tickSize || "1",
			m.stepSize || "0.001",
		);
		const tokenKey = m.baseToken.toUpperCase();
		const list = mmBotsByToken.get(tokenKey) ?? [];
		list.push(mm);
		mmBotsByToken.set(tokenKey, list);
		allMmBots.push(mm);

		const taker = new TakerBot(
			takerClient,
			m.id,
			m.symbol,
			m.stepSize || "0.001",
		);
		takerBots.push(taker);

		console.log(`[Bot Manager] Registered MM and Taker for ${m.symbol}`);
	}

	let activeWs: WebSocket | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let takerStartTimer: ReturnType<typeof setTimeout> | null = null;
	let takersStarted = false;
	let shuttingDown = false;

	function connectWebSocket() {
		if (shuttingDown) return;

		// Pass MM token on handshake so ws gateway routes pub:user:bot_market_maker fills straight here
		const ws = new WebSocket(`${WS_URL}?token=${mmToken}`);
		activeWs = ws;

		ws.onopen = () => {
			if (shuttingDown || activeWs !== ws) return;
			console.log("[BOT Manager] Connected to Ws Gateway");

			const channels = [
				...new Set(markets.map((m) => wsChannels.markPrice(m.baseToken))),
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
				if (price > 0 && bots) {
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

	const shutdown = () => {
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
		process.exit(0);
	};

	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

main().catch((err) => {
	console.error("[Bot Manager] Fatal error:", getErrorMessage(err));
	process.exit(1);
});
