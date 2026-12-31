import {
  CANDLE_INTERVAL_SECONDS,
  SUPPORTED_BASE_TOKEN,
  type BaseToken,
  type CandleInterval,
} from "common/trading";
import {
  type ValidationResult,
  fail,
  isObjectRecord,
  ok,
  parseClampedQueryLimit,
  parsePositiveScalar,
  parseQueryString,
  parseRecordBody,
  parseRequiredString,
} from "../validation";

export { CANDLE_INTERVAL_SECONDS, type CandleInterval };

export function validateMarketTargetQuery(
  rawQuery: unknown,
  extraKeys: ReadonlyArray<string> = [],
): ValidationResult<{ marketId: string; symbol: string }> {
  const query = isObjectRecord(rawQuery) ? rawQuery : {};
  const keys = ["marketId", "id", "symbol", ...extraKeys];
  if (keys.some((key) => query[key] !== undefined && typeof query[key] !== "string")) {
    return fail("Invalid query parameter");
  }

  const marketId =
    parseQueryString(query.marketId) || parseQueryString(query.id);
  const symbol = parseQueryString(query.symbol);
  if (!marketId && !symbol) {
    return fail("marketId or symbol is required");
  }

  return ok({ marketId, symbol });
}

export function validateCandlesQuery(rawQuery: unknown): ValidationResult<{
  marketId: string;
  symbol: string;
  interval: CandleInterval;
  bucketSeconds: number;
  limit: number;
}> {
  const target = validateMarketTargetQuery(rawQuery, ["interval", "limit"]);
  if (!target.ok) return target;

  const query = isObjectRecord(rawQuery) ? rawQuery : {};
  const intervalStr =
    query.interval === undefined ? "1m" : parseQueryString(query.interval);
  if (!Object.hasOwn(CANDLE_INTERVAL_SECONDS, intervalStr)) {
    return fail("Invalid candle interval");
  }

  const limitRes = parseClampedQueryLimit(query.limit, 300, 500);
  if (!limitRes.ok) return limitRes;

  const interval = intervalStr as CandleInterval;
  return ok({
    marketId: target.data.marketId,
    symbol: target.data.symbol,
    interval,
    bucketSeconds: CANDLE_INTERVAL_SECONDS[interval],
    limit: limitRes.data,
  });
}

export function validateRecentTradesQuery(rawQuery: unknown): ValidationResult<{
  marketId: string;
  symbol: string;
  limit: number;
}> {
  const target = validateMarketTargetQuery(rawQuery, ["limit"]);
  if (!target.ok) return target;

  const query = isObjectRecord(rawQuery) ? rawQuery : {};
  const limitRes = parseClampedQueryLimit(query.limit, 50, 100);
  if (!limitRes.ok) return limitRes;

  return ok({
    marketId: target.data.marketId,
    symbol: target.data.symbol,
    limit: limitRes.data,
  });
}

export interface ValidatedCreateMarket {
  symbol: string;
  slug: string;
  baseToken: BaseToken;
  imgUrl?: string;
  tickSize: string;
  stepSize: string;
}

export function validateCreateMarketBody(
  rawBody: unknown,
): ValidationResult<ValidatedCreateMarket> {
  const body = parseRecordBody(rawBody);
  if (!body.ok) return body;

  const {
    imgUrl,
    tickSize = "0.1",
    stepSize = "0.001",
  } = body.data;
  const symbol = parseRequiredString(body.data.symbol);
  const slug = parseRequiredString(body.data.slug);
  const baseTokenRaw = parseRequiredString(body.data.baseToken);

  if (!symbol || !slug || !baseTokenRaw) {
    return fail("symbol, slug, and baseToken are required");
  }

  if (imgUrl !== undefined && imgUrl !== null && typeof imgUrl !== "string") {
    return fail("Invalid imgUrl");
  }

  const normalizedToken = baseTokenRaw.toUpperCase();
  if (!(SUPPORTED_BASE_TOKEN as readonly string[]).includes(normalizedToken)) {
    return fail("Unsupported base token");
  }

  const tickSizeStr = parsePositiveScalar(tickSize);
  const stepSizeStr = parsePositiveScalar(stepSize);
  if (!tickSizeStr || !stepSizeStr) {
    return fail("tickSize and stepSize must be positive numbers");
  }

  const normalizedImgUrl = typeof imgUrl === "string" ? imgUrl.trim() : "";

  return ok({
    symbol,
    slug,
    baseToken: normalizedToken as BaseToken,
    imgUrl: normalizedImgUrl || undefined,
    tickSize: tickSizeStr,
    stepSize: stepSizeStr,
  });
}
