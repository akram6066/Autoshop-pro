"use server";

import { createServerSupabaseClient } from "@/lib/supabase/server";
import { logEvent } from "./logger";
import { classifyError } from "./classify-error";

// Server actions are reachable by anyone who can POST to the app, so this one
// only records errors from signed-in users and bounds everything it stores.
const MAX_MESSAGE = 500;
const MAX_DIGEST = 100;
const MAX_PATH = 200;

export async function logClientError(
  message: string,
  digest: string | undefined,
  path: string,
): Promise<void> {
  let userId: string | null = null;
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    userId = user?.id ?? null;
  } catch {
    // Reporting an error must never raise another one.
    return;
  }
  // Anonymous callers are ignored (Sentry still captures browser errors).
  if (!userId) return;

  const text = String(message || "Client-side error").slice(0, MAX_MESSAGE);
  const safePath = path ? String(path).slice(0, MAX_PATH) : undefined;
  const category = classifyError(new Error(text), safePath ?? "");
  await logEvent({
    category,
    level: "error",
    message: text,
    details: digest
      ? { digest: String(digest).slice(0, MAX_DIGEST) }
      : undefined,
    path: safePath,
    userId,
  });
}
