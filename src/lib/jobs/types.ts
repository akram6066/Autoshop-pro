import type { adminDb } from "@/lib/admin/db";
import type { logEvent } from "@/lib/admin/logger";

/**
 * Scheduled jobs are plain async functions. They know nothing about HTTP,
 * Vercel or any scheduler: a route handler, a CLI script or a future VPS timer
 * can all call them. Dependencies are injectable so they can be tested without
 * a database.
 */
export type AdminDb = ReturnType<typeof adminDb>;
export type JobLogger = typeof logEvent;

export type JobResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface JobDeps {
  db?: AdminDb;
  log?: JobLogger;
}
