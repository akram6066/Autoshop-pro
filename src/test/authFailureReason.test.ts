/**
 * Failed-login audit payload: only a fixed reason code is ever produced (F5).
 * Pure unit tests of authFailureReason; the database side (what happens if an
 * old client still sends an e-mail) is tested in tests/db/logSecurityEventHardening.db.test.ts.
 */
import { describe, expect, it } from "vitest";
import { authFailureReason } from "@/app/(auth)/login/components/authUtils";

describe("authFailureReason", () => {
  it.each([
    ["Invalid login credentials", "invalid_credentials"],
    ["invalid credentials", "invalid_credentials"],
    ["Too many requests", "rate_limited"],
    ["email rate limit exceeded", "rate_limited"],
    ["User is banned", "user_banned"],
    ["Login timed out", "timeout"],
    ["fetch failed", "network"],
    ["something unexpected", "other"],
  ])("%s -> %s", (message, code) => {
    expect(authFailureReason(new Error(message), message)).toBe(code);
  });

  it("never returns text from the message or an e-mail address", () => {
    const allowed = new Set([
      "network",
      "invalid_credentials",
      "rate_limited",
      "user_banned",
      "timeout",
      "other",
    ]);
    for (const m of [
      "Invalid login credentials for victim@example.test",
      "user alice@example.test is banned",
      "password hunter2 rejected",
      "",
    ]) {
      const r = authFailureReason(new Error(m), m);
      expect(allowed.has(r), m).toBe(true);
      expect(r).not.toMatch(/@|hunter2|alice/);
    }
  });

  it("works with no message at all", () => {
    expect(authFailureReason(undefined)).toBe("other");
    expect(authFailureReason(null, "Sign-in failed")).toBe("other");
  });
});
