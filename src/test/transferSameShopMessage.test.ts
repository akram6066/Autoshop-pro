import { describe, it, expect } from "vitest";
import { friendlyError } from "@/lib/api/errors";

describe("cross-shop transfer refusal", () => {
  it("explains the same-shop rule instead of claiming missing owner permissions", () => {
    const msg = friendlyError(
      { message: "Not authorized for destination shop", code: "42501" },
      "Failed to transfer stock.",
    );
    expect(msg).toBe(
      "Stock can only be moved between locations of the same shop.",
    );
  });

  it("other authorization failures keep the owner message", () => {
    expect(
      friendlyError({ message: "Not authorized", code: "42501" }, "x"),
    ).toBe("You need owner permissions to do this.");
  });
});
