/**
 * Module mocks shared by the offline-queue test files (src/test/offlineQueue).
 * Imports nothing from the app, so vi.mock factories can load it safely:
 *
 *   vi.mock("@/lib/supabase/client", async () =>
 *     (await import("@/test/helpers/offlineQueueMocks")).supabaseClientModule);
 *
 * Not a test file itself (no .test. suffix).
 */
import { vi } from "vitest";

/** Supabase auth.getSession(); set per test via session() in the harness. */
export const mockGetSession = vi.fn();
/**
 * Supabase auth.getUser() — the Auth-server-validated user, used for
 * owner-only checks; set per test via session() in the harness.
 */
export const mockGetUser = vi.fn();
/** Supabase from(table); set per test via serverMemberships(). */
export const mockFrom = vi.fn();

export const supabaseClientModule = {
  createClient: () => ({
    auth: { getSession: mockGetSession, getUser: mockGetUser },
    from: mockFrom,
  }),
};

export const sentryModule = {
  captureException: vi.fn(),
  setSentryUser: vi.fn(),
  clearSentryUser: vi.fn(),
};
