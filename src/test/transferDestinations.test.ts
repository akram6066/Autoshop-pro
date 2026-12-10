import { describe, it, expect } from "vitest";
import { transferDestinationShops } from "@/lib/transfers/destinations";

const shops = [
  { id: "a", name: "A", role: "owner" },
  { id: "b", name: "B", role: "owner" },
  { id: "c", name: "C", role: "staff" },
];

describe("transferDestinationShops", () => {
  it("an owner of the current shop can send to any other shop they own, never to one where they are staff", () => {
    expect(transferDestinationShops(shops, "a").map((s) => s.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("staff in the current shop can only move stock inside that shop", () => {
    expect(transferDestinationShops(shops, "c").map((s) => s.id)).toEqual([
      "c",
    ]);
  });

  it("no current shop, or one the user does not belong to, offers nothing", () => {
    expect(transferDestinationShops(shops, null)).toEqual([]);
    expect(transferDestinationShops(shops, "zzz")).toEqual([]);
  });
});
