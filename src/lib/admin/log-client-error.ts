"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { logEvent } from "./logger";
import { classifyError } from "./classify-error";
import { rateLimitByIdentity } from "@/lib/api/rate-limit";
import { createServerSupabaseClient } from "@/lib/supabase/server";

const clientErrorSchema = z.object({
  message: z.string().max(2000),
  digest: z.string().max(120).optional(),
  path: z.string().max(500),
});

export async function logClientError(
  message: string,
  digest: string | undefined,
  path: string,
): Promise<void> {
  const parsed = clientErrorSchema.safeParse({ message, digest, path });
  if (!parsed.success) return;

  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";

  const rl = await rateLimitByIdentity(
    { name: "client-error-log", limit: 15, windowSec: 60 },
    ip,
  );
  if (!rl.ok) return;

  let userId: string | undefined;
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    userId = user?.id;
  } catch {
    // Best-effort user attribution
  }

  const cleanMessage = (
    parsed.data.message.trim() || "Client-side error"
  ).slice(0, 500);
  const cleanPath = parsed.data.path.trim() || undefined;
  const category = classifyError(new Error(cleanMessage), cleanPath);

  await logEvent({
    category,
    level: "error",
    message: cleanMessage,
    details: parsed.data.digest ? { digest: parsed.data.digest } : undefined,
    userId,
    path: cleanPath,
  });
}
