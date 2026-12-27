import type React from "react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { BottomTabs } from "./components/layout/BottomTabs";
import { Header } from "./components/layout/Header";
import { MarketTickerBar } from "./components/layout/MarketTickerBar";
import { StatusFooter } from "./components/layout/StatusFooter";
import { OrderEntry } from "./components/order/OrderEntry";
import { OrderbookLadder } from "./components/orderbook/OrderbookLadder";
import { TradeTape } from "./components/trades/TradeTape";
import { marketService } from "./services/api";
import { wsStoreSync } from "./services/wsStoreSync";
import { useAuthStore } from "./stores/useAuthStore";
import { useMarketStore } from "./stores/useMarketStore";
import { useUserStore } from "./stores/useUserStore";
import type { Market } from "./types";

const TradingChart = lazy(() =>
  import("./components/chart/TradingChart").then((m) => ({
    default: m.TradingChart,
  })),
);
const MarketsPage = lazy(() =>
  import("./components/markets/MarketsPage").then((m) => ({
    default: m.MarketsPage,
  })),
);
const PortfolioPage = lazy(() =>
  import("./components/portfolio/PortfolioPage").then((m) => ({
    default: m.PortfolioPage,
  })),
);
const AuthModal = lazy(() =>
  import("./components/modals/AuthModal").then((m) => ({
    default: m.AuthModal,
  })),
);
const ArchitectureModal = lazy(() =>
  import("./components/modals/ArchitectureModal").then((m) => ({
    default: m.ArchitectureModal,
  })),
);
const CreateMarketModal = lazy(() =>
  import("./components/modals/CreateMarketModal").then((m) => ({
    default: m.CreateMarketModal,
  })),
);
const DepositModal = lazy(() =>
  import("./components/modals/DepositModal").then((m) => ({
    default: m.DepositModal,
  })),
);
const WithdrawModal = lazy(() =>
  import("./components/modals/WithdrawModal").then((m) => ({
    default: m.WithdrawModal,
  })),
);

function getPageFromPath(pathname: string): "live" | "markets" | "portfolio" {
  const p = pathname.toLowerCase();
  if (p.startsWith("/markets")) return "markets";
  if (p.startsWith("/portfolio") || p.startsWith("/balances")) {
    return "portfolio";
  }
  return "live";
}

export const App: React.FC = () => {
  const [currentPage, setCurrentPage] = useState<
    "live" | "markets" | "portfolio"
  >(() =>
    typeof window !== "undefined"
      ? getPageFromPath(window.location.pathname)
      : "live",
  );
  const [middleTab, setMiddleTab] = useState<"book" | "trades">("book");
  const [mobileSection, setMobileSection] = useState<
    "chart" | "book" | "trade" | "positions"
  >("chart");
  const [selectedPrice, setSelectedPrice] = useState<string | null>(null);
  const [isCreateMarketOpen, setIsCreateMarketOpen] = useState(false);
  const [isDepositOpen, setIsDepositOpen] = useState(false);
  const [isWithdrawOpen, setIsWithdrawOpen] = useState(false);
  const [isArchitectureOpen, setIsArchitectureOpen] = useState(false);

  const setMarkets = useMarketStore((s) => s.setMarkets);
  const setActiveMarket = useMarketStore((s) => s.setActiveMarket);
  const markets = useMarketStore((s) => s.markets);
  const insuranceFundBalance = useMarketStore((s) => s.insuranceFundBalance);
  const wsConnected = useMarketStore((s) => s.wsConnected);
  const { isAuthModalOpen, closeAuthModal } = useAuthStore();

  const handleNavigate = useCallback(
    (page: "live" | "markets" | "portfolio", symbol?: string) => {
      setCurrentPage(page);
      const targetUrl =
        page === "markets"
          ? "/markets"
          : page === "portfolio"
            ? "/portfolio"
            : symbol
              ? `/live?market=${encodeURIComponent(symbol)}`
              : "/live";

      if (typeof window !== "undefined") {
        window.history.pushState({}, "", targetUrl);
      }

      if (page === "markets") {
        void useMarketStore.getState().fetchMarkets();
      }

      if (symbol) {
        const target = markets.find(
          (m) => m.symbol === symbol || m.id === symbol,
        );
        if (target) {
          setActiveMarket(target);
          wsStoreSync.switchSymbol(target.symbol);
        }
      }
    },
    [markets, setActiveMarket],
  );

  // Unified market selection handler used by MarketSelector, MarketsPage, and CreateMarketModal
  const handleSelectMarket = useCallback(
    (m: Market) => {
      setActiveMarket(m);
      wsStoreSync.switchSymbol(m.symbol);
      setCurrentPage("live");
      if (typeof window !== "undefined") {
        window.history.pushState(
          {},
          "",
          `/live?market=${encodeURIComponent(m.symbol)}`,
        );
      }
    },
    [setActiveMarket],
  );

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPage(getPageFromPath(window.location.pathname));
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  // Bootstrap persisted session check + initial markets and WS gateway once on mount
  useEffect(() => {
    void useAuthStore
      .getState()
      .verifySession()
      .then(() => {
        if (useAuthStore.getState().isAuthenticated) {
          void useUserStore.getState().fetchLiveUser();
        }
      });

    async function init() {
      const requestedMarket =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("market") || undefined
          : undefined;

      try {
        const marketsData = await marketService.getMarkets();
        if (Array.isArray(marketsData) && marketsData.length > 0) {
          setMarkets(marketsData, requestedMarket);
          const active = useMarketStore.getState().activeMarket ?? marketsData[0];
          wsStoreSync.connect(active.symbol);
        } else {
          wsStoreSync.connect("BTC_USDC");
        }
      } catch (err) {
        console.warn(
          "Could not load markets from API, connecting WS fallback:",
          err,
        );
        wsStoreSync.connect("BTC_USDC");
      }
    }

    void init();

    // Refresh 24h market stats and non-active market prices periodically so /live and /markets stay in sync
    const marketsTimer = setInterval(() => {
      void useMarketStore.getState().fetchMarkets();
    }, 5000);

    return () => {
      clearInterval(marketsTimer);
      wsStoreSync.disconnect();
    };
  }, [setMarkets]);

  return (
    <div className="flex min-h-screen lg:h-screen w-full flex-col bg-canvas text-slate-100 lg:overflow-hidden font-sans">
      <Header
        activePage={currentPage}
        onNavigate={handleNavigate}
        onOpenDeposit={() => setIsDepositOpen(true)}
        onOpenWithdraw={() => setIsWithdrawOpen(true)}
        onOpenArchitecture={() => setIsArchitectureOpen(true)}
      />

      {currentPage === "markets" ? (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center bg-canvas text-xs text-slate-400">
              Loading markets...
            </div>
          }
        >
          <MarketsPage
            onSelectMarket={handleSelectMarket}
            onOpenCreateMarket={() => setIsCreateMarketOpen(true)}
          />
        </Suspense>
      ) : currentPage === "portfolio" ? (
        <Suspense
          fallback={
            <div className="flex flex-1 items-center justify-center bg-canvas text-xs text-slate-400">
              Loading portfolio...
            </div>
          }
        >
          <PortfolioPage
            onOpenDeposit={() => setIsDepositOpen(true)}
            onOpenWithdraw={() => setIsWithdrawOpen(true)}
            onNavigateToLive={(sym) => handleNavigate("live", sym)}
          />
        </Suspense>
      ) : (
        <div className="flex flex-1 flex-col min-h-0 overflow-hidden px-2 pb-2 pt-1 gap-2">
          <MarketTickerBar
            onSelectMarket={handleSelectMarket}
            onOpenCreateMarket={() => setIsCreateMarketOpen(true)}
          />

          {/* Mobile / Tablet Section Switcher */}
          <div className="flex lg:hidden shrink-0 rounded-xl border border-borderDark bg-panel p-1 gap-1 text-xs">
            {(
              [
                ["chart", "Chart"],
                ["book", "Order Book"],
                ["trade", "Trade"],
                ["positions", "Positions"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setMobileSection(key)}
                className={`flex-1 rounded-lg py-1.5 text-center font-semibold transition ${
                  mobileSection === key
                    ? "bg-surface text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Desktop 3-pane Bento Workstation / Mobile Tabbed Panes */}
          <div className="flex flex-1 min-h-0 overflow-hidden flex-col lg:flex-row gap-2">
            {/* Left: Chart */}
            <div
              className={`${
                mobileSection === "chart" ? "flex h-[440px] sm:h-[500px]" : "hidden"
              } lg:flex lg:h-auto lg:flex-1 lg:min-w-0 lg:min-h-0 relative flex-col overflow-hidden rounded-xl border border-borderDark bg-panel`}
            >
              <Suspense
                fallback={
                  <div className="flex flex-1 items-center justify-center bg-panel text-xs text-slate-400">
                    Loading chart...
                  </div>
                }
              >
                <TradingChart />
              </Suspense>
            </div>

            {/* Middle: Orderbook & Trades */}
            <div
              className={`${
                mobileSection === "book" ? "flex h-[560px] sm:h-[580px]" : "hidden"
              } lg:flex lg:h-auto w-full lg:w-72 xl:w-[300px] shrink-0 lg:min-h-0 flex-col overflow-hidden rounded-xl border border-borderDark bg-panel`}
            >
              <div className="shrink-0 flex h-10 items-center gap-1 border-b border-borderDark bg-panel px-2 text-xs">
                <button
                  type="button"
                  onClick={() => setMiddleTab("book")}
                  className={`flex-1 rounded-lg py-1.5 text-center font-semibold transition ${
                    middleTab === "book"
                      ? "bg-surface text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Order Book
                </button>
                <button
                  type="button"
                  onClick={() => setMiddleTab("trades")}
                  className={`flex-1 rounded-lg py-1.5 text-center font-semibold transition ${
                    middleTab === "trades"
                      ? "bg-surface text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Recent Trades
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                {middleTab === "book" ? (
                  <OrderbookLadder
                    onSelectPrice={(p) => {
                      setSelectedPrice(p);
                      setMobileSection("trade");
                    }}
                  />
                ) : (
                  <TradeTape />
                )}
              </div>
            </div>

            {/* Right: Order Entry */}
            <div
              className={`${
                mobileSection === "trade" ? "flex" : "hidden"
              } lg:flex w-full lg:w-80 xl:w-[336px] shrink-0 min-h-0 flex-col overflow-hidden rounded-xl border border-borderDark bg-panel`}
            >
              <OrderEntry selectedPrice={selectedPrice} />
            </div>

            {/* Mobile Positions Pane */}
            {mobileSection === "positions" && (
              <div className="flex lg:hidden flex-1 min-h-[360px] flex-col overflow-hidden rounded-xl border border-borderDark bg-panel">
                <BottomTabs
                  onNavigateToPortfolio={() => handleNavigate("portfolio")}
                />
              </div>
            )}
          </div>

          {/* Desktop Bottom Tabs */}
          <div className="hidden lg:flex h-44 xl:h-48 shrink-0 min-h-[150px] flex-col overflow-hidden rounded-xl border border-borderDark bg-panel">
            <BottomTabs
              onNavigateToPortfolio={() => handleNavigate("portfolio")}
            />
          </div>
        </div>
      )}

      <StatusFooter
        wsConnected={wsConnected}
        onOpenArchitecture={() => setIsArchitectureOpen(true)}
      />

      {/* Single Global Modal Host */}
      <Suspense fallback={null}>
        {isAuthModalOpen && (
          <AuthModal isOpen={isAuthModalOpen} onClose={closeAuthModal} />
        )}
        {isArchitectureOpen && (
          <ArchitectureModal
            isOpen={isArchitectureOpen}
            onClose={() => setIsArchitectureOpen(false)}
            wsConnected={wsConnected}
            insuranceFundBalance={insuranceFundBalance}
          />
        )}
        {isCreateMarketOpen && (
          <CreateMarketModal
            isOpen={isCreateMarketOpen}
            onClose={() => setIsCreateMarketOpen(false)}
            onMarketCreated={handleSelectMarket}
          />
        )}
        {isDepositOpen && (
          <DepositModal
            isOpen={isDepositOpen}
            onClose={() => setIsDepositOpen(false)}
          />
        )}
        {isWithdrawOpen && (
          <WithdrawModal
            isOpen={isWithdrawOpen}
            onClose={() => setIsWithdrawOpen(false)}
          />
        )}
      </Suspense>
    </div>
  );
};

export default App;
