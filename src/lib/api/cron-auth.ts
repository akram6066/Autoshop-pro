import { createHash, timingSafeEqual } from "crypto";
import { NextResponse, type NextRequest } from "next/server";

function safeEqual(a: string, b: string): boolean {
  // Hash first so the comparison is constant-time for any input length.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** `openssl rand -hex 32` yields 64 characters; 32 is the floor we accept. */
export const CRON_SECRET_MIN_LENGTH = 32;

/** Template/placeholder fragments that must never be a live secret. */
const PLACEHOLDER_FRAGMENTS = [
  "change-me",
  "changeme",
  "your-",
  "generate-with",
  "placeholder",
  "example",
  "replace-me",
  "password",
  "secret-here",
  "todo",
] as const;

/**
 * Why a configured CRON_SECRET is unacceptable, or null when it is fine. The
 * reason never contains the value, so it is safe to log.
 */
export function cronSecretProblem(secret: string): string | null {
  if (secret.length < CRON_SECRET_MIN_LENGTH) {
    return `shorter than ${CRON_SECRET_MIN_LENGTH} characters`;
  }
  const lower = secret.toLowerCase();
  if (PLACEHOLDER_FRAGMENTS.some((f) => lower.includes(f))) {
    return "looks like a placeholder";
  }
  if (new Set(secret).size < 8) {
    return "too repetitive (fewer than 8 distinct characters)";
  }
  return null;
}

/**
 * Authorize a scheduled-job request. Returns null when allowed, otherwise the
 * response to send.
 *
 *   Vercel Cron  -> GET with `Authorization: Bearer $CRON_SECRET`
 *   pg_net / ext -> POST with the same bearer, or `x-cron-secret`
 *
 * A missing or weak CRON_SECRET (see cronSecretProblem) is a 503, so
 * misconfiguration is obvious and a guessable secret never authorizes anything; a
 * wrong or missing credential is a 401. Comparison is constant time.
 */
export function authorizeCron(req: NextRequest, label: string) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    console.error(`[${label}] CRON_SECRET env var is not set`);
    return NextResponse.json(
      { error: "Service misconfigured" },
      { status: 503 },
    );
  }
  const problem = cronSecretProblem(expected);
  if (problem) {
    console.error(`[${label}] CRON_SECRET rejected: ${problem}`);
    return NextResponse.json(
      { error: "Service misconfigured" },
      { status: 503 },
    );
  }

  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const provided = bearer ?? req.headers.get("x-cron-secret");

  if (!provided || !safeEqual(provided, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
