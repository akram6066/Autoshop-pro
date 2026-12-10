import { describe, it, expect } from "vitest";
import { friendlyError } from "@/lib/api/errors";

describe("refused transfer into another shop", () => {
  it("explains the owner-of-both rule instead of claiming missing owner permissions", () => {
    const msg = friendlyError(
      { message: "Not authorized for destination shop", code: "42501" },
      "Failed to transfer stock.",
    );
    expect(msg).toBe(
      "You can only move stock to another shop if you own both shops.",
    );
  });

  it("other authorization failures get the neutral message", () => {
    expect(
      friendlyError({ message: "Not authorized", code: "42501" }, "x"),
    ).toBe(
      "You do not have permission to do this. Ask the shop owner if you need access.",
    );
  });
});
