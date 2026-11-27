/**
 * BE-10 (hotfix): logClientError is a server action, so anyone who can POST to
 * the app can call it. It used to write admin_logs (service role) for ANY
 * caller with unbounded path/digest. Now only signed-in users are recorded, the
 * entry carries their id, and every stored field is bounded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getUser, createServerSupabaseClient, logEvent } = vi.hoisted(() => {
  const getUser = vi.fn();
  return {
    getUser,
    createServerSupabaseClient: vi.fn(async () => ({ auth: { getUser } })),
    logEvent: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/supabase/server", () => ({ createServerSupabaseClient }));
vi.mock("@/lib/admin/logger", () => ({ logEvent }));

import { logClientError } from "@/lib/admin/log-client-error";

const USER = "00000000-0000-4000-8000-0000000000aa";

beforeEach(() => {
  vi.clearAllMocks();
  createServerSupabaseClient.mockImplementation(async () => ({
    auth: { getUser },
  }));
  getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
});

describe("logClientError", () => {
  it("ignores an anonymous caller: nothing is written", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });
    await logClientError("boom", "digest", "/anything");
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("ignores a caller whose session lookup fails", async () => {
    getUser.mockRejectedValue(new Error("auth down"));
    await expect(
      logClientError("boom", undefined, "/x"),
    ).resolves.toBeUndefined();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("never throws when the Supabase client cannot be created", async () => {
    createServerSupabaseClient.mockRejectedValue(new Error("env missing"));
    await expect(
      logClientError("boom", undefined, "/x"),
    ).resolves.toBeUndefined();
    expect(logEvent).not.toHaveBeenCalled();
  });

  it("records a signed-in user's error, attributed to them", async () => {
    await logClientError("Something broke", "abc123", "/inventory");
    expect(logEvent).toHaveBeenCalledTimes(1);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: "Something broke",
        details: { digest: "abc123" },
        path: "/inventory",
        userId: USER,
      }),
    );
  });

  it("bounds message, digest and path", async () => {
    await logClientError(
      "m".repeat(10_000),
      "d".repeat(10_000),
      "/p".repeat(5_000),
    );
    const arg = logEvent.mock.calls[0][0] as unknown as {
      message: string;
      details: { digest: string };
      path: string;
    };
    expect(arg.message).toHaveLength(500);
    expect(arg.details.digest).toHaveLength(100);
    expect(arg.path).toHaveLength(200);
  });

  it("omits details when there is no digest, and defaults an empty message", async () => {
    await logClientError("", undefined, "");
    const arg = logEvent.mock.calls[0][0] as unknown as {
      message: string;
      details?: unknown;
      path?: string;
    };
    expect(arg.message).toBe("Client-side error");
    expect(arg.details).toBeUndefined();
    expect(arg.path).toBeUndefined();
  });

  it("coerces non-string input instead of storing objects", async () => {
    await logClientError(
      { evil: "payload" } as unknown as string,
      12345 as unknown as string,
      42 as unknown as string,
    );
    const arg = logEvent.mock.calls[0][0] as unknown as {
      message: string;
      details: { digest: string };
      path: string;
    };
    expect(typeof arg.message).toBe("string");
    expect(arg.details.digest).toBe("12345");
    expect(arg.path).toBe("42");
  });
});
