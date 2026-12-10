/**
 * Sanitize errors before returning them to the client.
 *
 * Raw Supabase / Postgres error messages can leak schema info, table names,
 * column names, RLS policy names, and SQL fragments. We map known cases to
 * user-friendly messages and return a generic message for everything else.
 *
 * The original error is always logged server-side via the `log` callback so
 * we don't lose debuggability.
 */

interface SanitizeOptions {
  log?: (err: unknown) => void;
  fallback?: string;
}

const KNOWN_PATTERNS: Array<{
  pattern: RegExp;
  message: string;
  status: number;
}> = [
  {
    pattern: /already (been )?registered|already exists/i,
    message: "An account with this email already exists",
    status: 409,
  },
  {
    pattern: /invalid.*credentials|invalid.*password/i,
    message: "Invalid email or password",
    status: 401,
  },
  {
    pattern: /email.*not.*confirmed/i,
    message: "Please confirm your email before signing in",
    status: 401,
  },
  {
    pattern: /rate limit|too many requests/i,
    message: "Too many attempts. Please wait a few minutes.",
    status: 429,
  },
  {
    pattern: /jwt.*expired|invalid.*jwt/i,
    message: "Your session has expired. Please sign in again.",
    status: 401,
  },
  {
    pattern: /shop_suspended/i,
    message:
      "This business is suspended, so new records can't be added. Please contact support.",
    status: 403,
  },
  {
    pattern: /insufficient stock/i,
    message: "Not enough stock for this sale",
    status: 409,
  },
  {
    pattern: /duplicate key|unique.*constraint|23505/i,
    message:
      "A product or record with this SKU or Name already exists in your inventory.",
    status: 409,
  },
  {
    pattern: /products_room_id_fkey/i,
    message: "The selected storage location is invalid or does not exist.",
    status: 400,
  },
  {
    pattern: /violates foreign key constraint|foreign key/i,
    message:
      "Cannot remove this item because it is referenced in past sales or activity history.",
    status: 409,
  },
  {
    pattern: /check constraint|chk_|value out of range/i,
    message:
      "Please verify your numbers. Prices and quantities must be positive whole amounts.",
    status: 400,
  },
  {
    pattern: /null value in column|violates not-null/i,
    message: "Please fill in all required fields before saving.",
    status: 400,
  },
  {
    pattern: /failed to fetch|networkerror|load failed|network request failed/i,
    message:
      "Connection problem. Changes are queued offline and will sync when online.",
    status: 503,
  },
  {
    pattern: /this account is view-only/i,
    message: "You have view-only access, so you cannot change anything.",
    status: 403,
  },
  {
    pattern: /not authorized for destination shop/i,
    message: "You can only move stock to another shop if you own both shops.",
    status: 403,
  },
  {
    pattern: /unauthenticated/i,
    message: "Your session has expired. Please sign in again.",
    status: 401,
  },
  {
    pattern: /permission denied|not authorized|42501/i,
    message:
      "You do not have permission to do this. Ask the shop owner if you need access.",
    status: 403,
  },
  {
    pattern: /sales[ _-]monthly[ _-]limit/i,
    message:
      "Monthly sales limit reached for your plan. Upgrade to keep selling.",
    status: 403,
  },
  {
    pattern: /product[ _-]limit/i,
    message:
      "Product limit reached for your plan. Upgrade to add more products.",
    status: 403,
  },
  {
    pattern: /room[ _-]limit/i,
    message: "Room limit reached for your plan.",
    status: 403,
  },
  {
    pattern: /category[ _-]limit/i,
    message: "Category limit reached for your plan.",
    status: 403,
  },
  {
    pattern: /staff[ _-]limit/i,
    message: "Staff limit reached for your plan.",
    status: 403,
  },
  {
    pattern: /limit reached|over limit|maximum.*exceeded/i,
    message: "You have reached the limit for your plan",
    status: 403,
  },
];

/**
 * The database words some refusals precisely ("You do not have permission to transfer stock",
 * "Only owners can archive products"). Those already say what is wrong, so show them instead of
 * a blanket "owner permissions" message that is wrong for permissions an owner can grant. Only
 * the "do not have permission" wording is rewritten (to add who can grant it); "Only owners can
 * ..." messages are left exactly as the database words them.
 * Returns null when the error is not one of these specific refusals.
 */
export function specificPermissionMessage(raw: string): string | null {
  const noPermission = /you do not have permission to ([^.\n]{3,80})/i.exec(
    raw,
  );
  if (noPermission) {
    return `You do not have permission to ${noPermission[1].trim()}. Ask the shop owner to allow it.`;
  }
  return null;
}

/**
 * Client-safe: translate a raw Supabase/Postgres error into a plain-English
 * message the user can act on. Never leaks constraint names or SQL fragments.
 */
export function friendlyError(
  err: unknown,
  fallback = "Something went wrong. Please try again.",
): string {
  const raw = extractMessage(err);
  if (!raw) return fallback;

  // Unique constraint violations — check constraint/table name for specificity
  if (/duplicate key|unique.*constraint|23505/i.test(raw)) {
    if (/categories_/i.test(raw))
      return "A category with that name already exists.";
    if (/products_/i.test(raw))
      return "A product with this SKU or Name already exists.";
    if (/shops_/i.test(raw)) return "A shop with that name already exists.";
    if (/profiles_/i.test(raw))
      return "An account with this email already exists.";
    return "This already exists. Please use a different name or SKU.";
  }

  const specific = specificPermissionMessage(raw);
  if (specific) return specific;

  // Walk the rest of the known patterns
  for (const { pattern, message } of KNOWN_PATTERNS) {
    if (pattern.test(raw)) return message;
  }

  // Anything that looks technical never reaches a customer.
  if (looksTechnical(raw)) return fallback;

  return raw.length > 150 ? fallback : raw;
}

/**
 * Deny-list of text that must never be shown to a customer: database and
 * schema details, runtime/JS errors, stack traces, URLs, hostnames, IP
 * addresses, file paths, tokens and keys, and bare HTTP/server failure text.
 * Messages we WRITE for customers (RPC `RAISE EXCEPTION` text, validation
 * messages) are plain sentences and pass through.
 */
const TECHNICAL_PATTERNS: RegExp[] = [
  // Database / PostgREST
  /relation\s+"?\w+"?|column\s+"?\w+"?|syntax error|syntax near|\bpg_|pgrst|violates|constraint|sqlstate|invalid input (value for enum|syntax for type)|\bpostgres|row-level security|\bRLS\b|policy for (table|relation)/i,
  // JavaScript runtime errors
  /\b(TypeError|ReferenceError|SyntaxError|RangeError|AggregateError|AbortError)\b|undefined is not|cannot read propert|is not a function|is not defined|unexpected token|JSON\.parse|\bin JSON\b|\[object /i,
  // Stack traces and file paths
  /\n\s+at\s|\bat\s+\S+\s+\(|\.(ts|tsx|js|jsx|mjs|cjs):\d+|node_modules|[A-Za-z]:\\|\/(usr|var|home|src|app)\//i,
  // Network / server failure text (not meant for customers)
  /\b(ECONN\w+|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|name resolution|getaddrinfo|fetch failed|internal server error|bad gateway|service unavailable|gateway time-?out|upstream)\b/i,
  // URLs, hostnames, IPs
  /https?:\/\/|\b[a-z0-9-]+\.(supabase\.(co|in)|vercel\.app|upstash\.io|sentry\.io)\b|\b\d{1,3}(\.\d{1,3}){3}\b/i,
  // Secrets and tokens
  /\beyJ[A-Za-z0-9_-]{10,}|\b(sb|sk|pk)_[A-Za-z0-9_]{8,}|\b(api[_ -]?key|secret|bearer|service[_ -]?role|anon key)\b/i,
  // Raw status lines such as "500 Internal..." or "HTTP 502"
  /^\s*(HTTP\s*)?[45]\d\d\b/i,
];

export function looksTechnical(raw: string): boolean {
  return TECHNICAL_PATTERNS.some((p) => p.test(raw));
}

export function sanitizeError(
  err: unknown,
  opts: SanitizeOptions = {},
): { message: string; status: number } {
  const fallback = opts.fallback ?? "Something went wrong. Please try again.";

  // Always log the real error server-side
  if (opts.log) {
    opts.log(err);
  } else {
    console.error("[api] error:", err);
  }

  const raw = extractMessage(err);
  if (!raw) return { message: fallback, status: 500 };

  const specific = specificPermissionMessage(raw);
  if (specific) return { message: specific, status: 403 };

  for (const { pattern, message, status } of KNOWN_PATTERNS) {
    if (pattern.test(raw)) return { message, status };
  }

  return { message: fallback, status: 500 };
}

export function extractMessage(err: unknown): string | null {
  if (!err) return null;
  if (typeof err === "string") return err;
  if (typeof err === "object" && err !== null) {
    const e = err as { message?: unknown; error?: unknown; details?: unknown };
    if (typeof e.message === "string" && e.message.trim()) return e.message;
    if (typeof e.error === "string" && e.error.trim()) return e.error;
    if (typeof e.details === "string" && e.details.trim()) return e.details;
  }
  return null;
}

export function normalizeError(
  err: unknown,
  fallback = "Something went wrong. Please try again.",
): Error {
  if (err instanceof Error) return err;
  const msg = extractMessage(err);
  const error = new Error(msg || fallback);
  if (typeof err === "object" && err !== null) {
    Object.assign(error, err);
  }
  return error;
}
