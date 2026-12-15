import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { TradingChart } from "./components/chart/TradingChart";
import { BottomTabs } from "./components/layout/BottomTabs";
import { Header } from "./components/layout/Header";
import { MarketsPage } from "./components/markets/MarketsPage";
import { AuthModal } from "./components/modals/AuthModal";
import { CreateMarketModal } from "./components/modals/CreateMarketModal";
import { DepositModal } from "./components/modals/DepositModal";
import { WithdrawModal } from "./components/modals/WithdrawModal";
import { OrderEntry } from "./components/order/OrderEntry";
import { OrderbookLadder } from "./components/orderbook/OrderbookLadder";
import { PortfolioPage } from "./components/portfolio/PortfolioPage";
import { TradeTape } from "./components/trades/TradeTape";
import { marketService } from "./services/api";
import { wsStoreSync } from "./services/wsStoreSync";
import { useAuthStore } from "./stores/useAuthStore";
import { useMarketStore } from "./stores/useMarketStore";
import type { Market } from "./types";

function getPageFromPath(pathname: string): "live" | "markets" | "portfolio" {
  const p = pathname.toLowerCase();
  if (p.startsWith("/markets")) return "markets";
  if (p.startsWith("/portfolio") || p.startsWith("/balances")) {
    return "portfolio";
  }
  return "live";
}

export const App: React.FC = () => {
  const [currentPage, setCurrentPage] = useState<"live" | "markets" | "portfolio">(
    () =>
      typeof window !== "undefined"
        ? getPageFromPath(window.location.pathname)
        : "live",
  );
  const [middleTab, setMiddleTab] = useState<"book" | "trades">("book");
  const [selectedPrice, setSelectedPrice] = useState<string | null>(null);
  const [isCreateMarketOpen, setIsCreateMarketOpen] = useState(false);
  const [isDepositOpen, setIsDepositOpen] = useState(false);
  const [isWithdrawOpen, setIsWithdrawOpen] = useState(false);

  const setMarkets = useMarketStore((s) => s.setMarkets);
  const setActiveMarket = useMarketStore((s) => s.setActiveMarket);
  const markets = useMarketStore((s) => s.markets);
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

  // unified market selection handler used by Header dropdown, MarketsPage, and CreateMarketModal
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

  // bootstrap persisted session check + initial markets and WS gateway once on mount
  useEffect(() => {
    void useAuthStore.getState().verifySession();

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

    return () => {
      wsStoreSync.disconnect();
    };
  }, [setMarkets]);

  return (
    <div className="flex h-screen w-screen flex-col bg-canvas text-slate-100 overflow-x-auto overflow-y-hidden font-sans">
      <Header
        activePage={currentPage}
        onNavigate={handleNavigate}
        onSelectMarket={handleSelectMarket}
        onOpenCreateMarket={() => setIsCreateMarketOpen(true)}
        onOpenDeposit={() => setIsDepositOpen(true)}
        onOpenWithdraw={() => setIsWithdrawOpen(true)}
      />

      {currentPage === "markets" ? (
        <MarketsPage
          onSelectMarket={handleSelectMarket}
          onOpenCreateMarket={() => setIsCreateMarketOpen(true)}
        />
      ) : currentPage === "portfolio" ? (
        <PortfolioPage
          onOpenDeposit={() => setIsDepositOpen(true)}
          onOpenWithdraw={() => setIsWithdrawOpen(true)}
          onNavigateToLive={(sym) => handleNavigate("live", sym)}
        />
      ) : (
        <div className="flex flex-1 flex-col overflow-hidden min-h-0 min-w-[960px]">
          <div className="flex flex-1 min-h-0 overflow-hidden">
            <div className="flex-1 min-w-[360px] min-h-0 relative border-r border-borderDark flex flex-col overflow-hidden">
              <TradingChart />
            </div>

            <div className="w-80 shrink-0 min-w-[300px] min-h-0 flex flex-col border-r border-borderDark overflow-hidden bg-panel">
              <div className="shrink-0 flex h-8 items-center border-b border-borderDark bg-panel px-2 text-xs">
                <button
                  type="button"
                  onClick={() => setMiddleTab("book")}
                  className={`flex-1 py-1 text-center font-semibold transition ${
                    middleTab === "book"
                      ? "border-b-2 border-accent text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Order Book
                </button>
                <button
                  type="button"
                  onClick={() => setMiddleTab("trades")}
                  className={`flex-1 py-1 text-center font-semibold transition ${
                    middleTab === "trades"
                      ? "border-b-2 border-accent text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Recent Trades
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                {middleTab === "book" ? (
                  <OrderbookLadder onSelectPrice={(p) => setSelectedPrice(p)} />
                ) : (
                  <TradeTape />
                )}
              </div>
            </div>

            <div className="w-72 md:w-80 shrink-0 min-w-[280px] min-h-0 flex flex-col overflow-hidden bg-panel">
              <OrderEntry selectedPrice={selectedPrice} />
            </div>
          </div>

          <div className="h-56 md:h-60 shrink-0 min-h-[160px] flex flex-col overflow-hidden border-t border-borderDark">
            <BottomTabs
              onNavigateToPortfolio={() => handleNavigate("portfolio")}
            />
          </div>
        </div>
      )}

      {/* Single Global Modal Host */}
      <AuthModal isOpen={isAuthModalOpen} onClose={closeAuthModal} />
      <CreateMarketModal
        isOpen={isCreateMarketOpen}
        onClose={() => setIsCreateMarketOpen(false)}
        onMarketCreated={handleSelectMarket}
      />
      <DepositModal
        isOpen={isDepositOpen}
        onClose={() => setIsDepositOpen(false)}
      />
      <WithdrawModal
        isOpen={isWithdrawOpen}
        onClose={() => setIsWithdrawOpen(false)}
      />
    </div>
  );
};

export default App;
