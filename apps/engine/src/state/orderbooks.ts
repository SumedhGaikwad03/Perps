import {
  Decimal,
  SUPPORTED_BASE_TOKEN,
  safeDecimal,
} from "common";
import type { OrderBook, PriceLevel } from "../types";

// Master register for all active order books in RAM
const orderBooks = new Map<string, OrderBook>();

// normalize price strings ("100.0" -> "100") so equivalent prices share one resting level
export function canonicalizePrice(price: Decimal.Value): string | null {
  const parsedPrice = safeDecimal(price);
  return parsedPrice?.gt(0) ? parsedPrice.toString() : null;
}

function lowerBoundPrice(
  sorted: string[],
  targetPrice: Decimal,
  descending: boolean,
): number {
  let left = 0;
  let right = sorted.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    const midKey = sorted[mid];
    if (!midKey) break;
    const comparison = new Decimal(midKey).comparedTo(targetPrice);
    if (descending ? comparison > 0 : comparison < 0) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  return left;
}

function insertSortedPrice(
  sorted: string[],
  priceKey: string,
  descending: boolean,
): void {
  const targetPrice = new Decimal(priceKey);
  const insertIdx = lowerBoundPrice(sorted, targetPrice, descending);
  for (let i = insertIdx; i < sorted.length; i++) {
    const existingKey = sorted[i];
    if (!existingKey || !new Decimal(existingKey).eq(targetPrice)) break;
    if (existingKey === priceKey) return;
  }
  sorted.splice(insertIdx, 0, priceKey);
}

function removeSortedPrice(
  sorted: string[],
  priceKey: string,
  descending: boolean,
): void {
  const targetPrice = new Decimal(priceKey);
  const startIdx = lowerBoundPrice(sorted, targetPrice, descending);
  for (let i = startIdx; i < sorted.length; i++) {
    const existingKey = sorted[i];
    if (!existingKey || !new Decimal(existingKey).eq(targetPrice)) break;
    if (existingKey === priceKey) {
      sorted.splice(i, 1);
      return;
    }
  }
  const fallbackIdx = sorted.indexOf(priceKey);
  if (fallbackIdx !== -1) {
    sorted.splice(fallbackIdx, 1);
  }
}

function sortBookKeys(
  sideMap: Map<string, PriceLevel>,
  descending: boolean,
): string[] {
  return Array.from(sideMap.keys()).sort((a, b) =>
    descending
      ? new Decimal(b).comparedTo(a)
      : new Decimal(a).comparedTo(b),
  );
}

// returns cached sorted price keys (bids desc, asks asc), building lazily on first access
export function getSortedBookPrices(
  book: OrderBook,
  side: "BID" | "ASK",
): string[] {
  if (side === "BID") {
    if (!book.sortedBids) {
      book.sortedBids = sortBookKeys(book.bids, true);
    }
    return book.sortedBids;
  }
  if (!book.sortedAsks) {
    book.sortedAsks = sortBookKeys(book.asks, false);
  }
  return book.sortedAsks;
}

export function getOrCreateBookPriceLevel(
  book: OrderBook,
  side: "BID" | "ASK",
  priceKey: string,
): PriceLevel {
  const canonicalKey = canonicalizePrice(priceKey) ?? priceKey;
  const isBid = side === "BID";
  const sideMap = isBid ? book.bids : book.asks;
  const existing = sideMap.get(canonicalKey);
  if (existing) return existing;

  const level: PriceLevel = { orders: [], totalQty: "0" };
  sideMap.set(canonicalKey, level);

  const sorted = isBid ? book.sortedBids : book.sortedAsks;
  if (sorted) {
    insertSortedPrice(sorted, canonicalKey, isBid);
  }
  return level;
}

export function deleteBookPriceLevel(
  book: OrderBook,
  side: "BID" | "ASK",
  priceKey: string,
): boolean {
  const canonicalKey = canonicalizePrice(priceKey) ?? priceKey;
  const isBid = side === "BID";
  const sideMap = isBid ? book.bids : book.asks;
  const deleted = sideMap.delete(canonicalKey);
  if (!deleted) return false;

  const sorted = isBid ? book.sortedBids : book.sortedAsks;
  if (sorted) {
    removeSortedPrice(sorted, canonicalKey, isBid);
  }
  return true;
}

export function getOrderBook(marketId: string): OrderBook | undefined {
  return orderBooks.get(marketId);
}

export function setOrderBook(marketId: string, book: OrderBook): void {
  orderBooks.set(marketId, book);
}

export function hasOrderBook(marketId: string): boolean {
  return orderBooks.has(marketId);
}

export function getOrderBooksCount(): number {
  return orderBooks.size;
}

export function getAllOrderBooks(): IterableIterator<[string, OrderBook]> {
  return orderBooks.entries();
}

export function clearOrderBooks(): void {
  orderBooks.clear();
}

// check against shared list from common instead of keeping a duplicate map here
export function isBaseTokenSupported(baseToken: string): boolean {
  if (!baseToken) return false;
  return (SUPPORTED_BASE_TOKEN as readonly string[]).includes(
    baseToken.toUpperCase(),
  );
}
