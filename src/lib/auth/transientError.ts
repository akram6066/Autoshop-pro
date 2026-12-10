/**
 * Is this auth error a temporary hiccup (the sign-in server or the network briefly unavailable)
 * rather than a real "this session is not valid" answer?
 *
 * supabase-js does NOT throw for these: getUser() returns { user: null, error }, so code that only
 * looks at `user` treats a deploy cold start, a Supabase maintenance window or a dropped connection
 * as "logged out" and sends the person to the login page. Only a definite refusal (no session, an
 * invalid or used-up token, a 4xx answer) should do that.
 */
export function isTransientAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; status?: unknown; message?: unknown };
  if (e.name === "AuthRetryableFetchError") return true;
  if (typeof e.status === "number" && (e.status === 0 || e.status >= 500)) {
    return true;
  }
  const message = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return /failed to fetch|fetch failed|networkerror|network request failed|load failed|timed? ?out|econn|socket hang up|service unavailable|bad gateway|gateway time-?out/.test(
    message,
  );
}
