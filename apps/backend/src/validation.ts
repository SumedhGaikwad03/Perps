import { safeDecimal } from "common/decimal";

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; message: string };

export function ok<T>(data: T): ValidationResult<T> {
  return { ok: true, data };
}

export function fail(message: string, status = 400): ValidationResult<never> {
  return { ok: false, status, message };
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRecordBody(
  rawBody: unknown,
  errorMessage = "Invalid request body",
): ValidationResult<Record<string, unknown>> {
  return isObjectRecord(rawBody) ? ok(rawBody) : fail(errorMessage);
}

// Rejects array/object query params like ?symbol[]=BTC before hitting Prisma.
export function parseQueryString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseRequiredString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function parsePositiveScalar(value: unknown): string | null {
  if (
    value === null ||
    value === undefined ||
    Array.isArray(value) ||
    typeof value === "object" ||
    typeof value === "boolean"
  ) {
    return null;
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = safeDecimal(str);
  return parsed?.gt(0) ? str : null;
}

export function parseClampedQueryLimit(
  rawLimit: unknown,
  defaultLimit: number,
  maxLimit: number,
): ValidationResult<number> {
  if (rawLimit === undefined) return ok(defaultLimit);
  if (typeof rawLimit !== "string") return fail("Invalid query parameter");

  const trimmed = rawLimit.trim();
  if (!/^-?\d+$/.test(trimmed)) return fail("Invalid limit");

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return fail("Invalid limit");

  return ok(Math.min(maxLimit, Math.max(1, parsed)));
}

export function validateCollateralBody(
  rawBody: unknown,
  invalidMessage: string,
): ValidationResult<{ amount: string }> {
  const body = parseRecordBody(rawBody, invalidMessage);
  if (!body.ok) return body;

  const amountStr = parsePositiveScalar(body.data.amount);
  return amountStr ? ok({ amount: amountStr }) : fail(invalidMessage);
}

export function validateAuthBody(
  rawBody: unknown,
): ValidationResult<{ username: string; password: string }> {
  const body = parseRecordBody(rawBody, "Username and password are required");
  if (!body.ok) return body;

  const username = parseRequiredString(body.data.username);
  const { password } = body.data;
  if (!username || typeof password !== "string" || password === "") {
    return fail("Username and password are required");
  }

  return ok({ username, password });
}
