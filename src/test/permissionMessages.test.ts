import { describe, it, expect } from "vitest";
import { friendlyError, sanitizeError } from "@/lib/api/errors";

const f = (message: string, code = "42501") =>
  friendlyError({ message, code }, "fallback");

describe("permission refusals show the real reason", () => {
  it("a view-only refusal says so instead of the generic permission message", () => {
    expect(
      f("This account is view-only. Ask the shop owner to change it."),
    ).toBe("You have view-only access, so you cannot change anything.");
  });

  it("a missing staff permission names the action and says who can grant it", () => {
    expect(f("You do not have permission to transfer stock")).toBe(
      "You do not have permission to transfer stock. Ask the shop owner to allow it.",
    );
    expect(f("You do not have permission to adjust stock")).toBe(
      "You do not have permission to adjust stock. Ask the shop owner to allow it.",
    );
    expect(f("You do not have permission to process returns")).toBe(
      "You do not have permission to process returns. Ask the shop owner to allow it.",
    );
  });

  it("owner-only messages are left exactly as the database words them", () => {
    for (const m of [
      "Only owners can archive products",
      "Only shop owners can void sales",
      "Only owners can change prices",
    ]) {
      expect(f(m)).toBe(m);
    }
  });

  it("a cross-shop refusal keeps its own explanation", () => {
    expect(f("Not authorized for destination shop")).toBe(
      "You can only move stock to another shop if you own both shops.",
    );
  });

  it("an expired session asks to sign in, not for owner rights", () => {
    expect(f("Unauthenticated")).toBe(
      "Your session has expired. Please sign in again.",
    );
  });

  it("any other authorization failure is neutral, not 'owner permissions'", () => {
    const m = f("Not authorized");
    expect(m).toBe(
      "You do not have permission to do this. Ask the shop owner if you need access.",
    );
    expect(m).not.toMatch(/owner permissions/i);
    expect(f("permission denied for table x", "42501")).toBe(m);
  });

  it("the server-side sanitizer returns the same specific reason with a 403", () => {
    expect(
      sanitizeError(
        { message: "You do not have permission to adjust stock" },
        { log: () => {} },
      ),
    ).toEqual({
      message:
        "You do not have permission to adjust stock. Ask the shop owner to allow it.",
      status: 403,
    });
  });

  it("does not leak SQL details", () => {
    expect(
      f('permission denied for relation "inventory_levels"', "42501"),
    ).not.toMatch(/inventory_levels/);
  });
});
