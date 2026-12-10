import { describe, it, expect } from "vitest";
import { isTransientAuthError } from "@/lib/auth/transientError";

describe("isTransientAuthError", () => {
  it("treats outages and dropped connections as temporary", () => {
    expect(
      isTransientAuthError({ name: "AuthRetryableFetchError", message: "x" }),
    ).toBe(true);
    expect(
      isTransientAuthError({ status: 503, message: "Service Unavailable" }),
    ).toBe(true);
    expect(isTransientAuthError({ status: 0, message: "" })).toBe(true);
    expect(isTransientAuthError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientAuthError({ message: "fetch failed" })).toBe(true);
    expect(isTransientAuthError({ message: "request timed out" })).toBe(true);
  });

  it("treats a real refusal as NOT temporary, so the person is sent to sign in", () => {
    expect(
      isTransientAuthError({
        name: "AuthSessionMissingError",
        status: 400,
        message: "Auth session missing!",
      }),
    ).toBe(false);
    expect(isTransientAuthError({ status: 401, message: "invalid JWT" })).toBe(
      false,
    );
    expect(
      isTransientAuthError({
        status: 400,
        message: "Invalid Refresh Token: Refresh Token Not Found",
      }),
    ).toBe(false);
    expect(
      isTransientAuthError({
        status: 403,
        message: "refresh_token_already_used",
      }),
    ).toBe(false);
  });

  it("no error, or something that is not an error, is not temporary", () => {
    expect(isTransientAuthError(null)).toBe(false);
    expect(isTransientAuthError(undefined)).toBe(false);
    expect(isTransientAuthError("boom")).toBe(false);
  });
});
