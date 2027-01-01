# Web Frontend Terminal (`apps/web`)

The **Web Frontend Terminal** is a multi-page derivatives trading terminal built with **React 19**, **TypeScript**, **Vite**, **Tailwind CSS**, **Zustand**, and **TradingView Lightweight Charts**.

For full UI architectural details, see [apps/web Documentation](../../docs/applications/WEB_FRONTEND.md).

---

## Key Features & Pages

### 1. Multi-Page Navigation
* **Live Trading Terminal (`/live`)**: Interactive L2 orderbook, live trade tape, historical candlestick chart (defaulting to `15m` via `DEFAULT_CHART_TIMEFRAME`, backed by `GET /market/candles` & `GET /market/trades`), smart order entry form, active positions, and open resting orders.
* **Markets Directory (`/markets`, lazy-loaded)**: 24-hour volume metrics, token search, base currency filters (`ALL`, `BTC`, `ETH`, `SOL`), and 1-click routing to `/live`.
* **Portfolio & Risk Dashboard (`/portfolio`, lazy-loaded)**: Account equity, available collateral, locked margin breakdown (positions vs orders), utilization ratio meter (<50% Safe, 50-80% Moderate, >80% High Risk), 2.5% MMR (`DEFAULT_MMR = 0.025`) maintenance margin, liquidation buffer, and cross-market positions.

### 2. Market Execution, Session & Charting
* **Public Historical Candlestick Engine**: Powered by [TradingView Lightweight Charts](https://tradingview.github.io/lightweight-charts/) fetching real OHLCV history across `1m`/`5m`/`15m`/`1h`/`4h`/`1D` and merging live fills into the active bar.
* **Demo Mode & Persistent Sessions**: Supports 1-click Demo Mode (`POST /api/v1/demo-login`) with paper collateral alongside standard accounts, validates saved JWTs against `GET /me` on boot, and clears stale sessions cleanly on `401`/`403`.
* **Real-Time Orderbook Ladder**: Decimal-sorted bids and asks depth bars with mid-price snapping and dynamic tick/step formatting.
* **Smart Reduce Only Order Flow**: Auto-detects active market position, aligns order side, validates size against `stepSize` with `Decimal`, enforces `$0.00` initial margin requirement, and supports `25%`/`50%`/`75%`/`100%` quick sizing.

---

## Running the Web Terminal

```bash
# Install dependencies
bun install

# Start Vite development server (Port 5173)
bun run dev

# Compile production bundle
bun run build

# Type check, lint & unit tests
bun run check-types
bun run lint
bun test
```
