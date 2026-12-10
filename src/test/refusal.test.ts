import { describe, expect, it } from "vitest";
import { isDefinitiveRefusal } from "@/lib/api/refusal";

describe("isDefinitiveRefusal", () => {
  it("database / business refusals are definitive", () => {
    for (const code of [
      "22023",
      "42501",
      "23505",
      "P0001",
      "P0002",
      "55000",
      "23514",
      "22P02",
      "42883",
    ]) {
      expect(isDefinitiveRefusal({ code }), code).toBe(true);
    }
  });

  it("transient classes are ambiguous (08 connection, 40 serialization/deadlock, 53 resources, 57 timeout/shutdown, 58 system, XX internal)", () => {
    for (const code of [
      "08000",
      "08006",
      "40001",
      "40P01",
      "53300",
      "57014",
      "57P01",
      "57P03",
      "58030",
      "XX000",
    ]) {
      expect(isDefinitiveRefusal({ code }), code).toBe(false);
    }
  });

  it("no SQLSTATE at all is ambiguous: network, gateway, empty, PostgREST, malformed", () => {
    for (const e of [
      null,
      undefined,
      {},
      { code: "" },
      { code: undefined },
      { code: 504 },
      { code: "504" },
      { code: "PGRST301" },
      { code: "FetchError" },
      { code: "ECONNRESET" },
      { code: "22023 " },
      { code: "22o23" },
    ]) {
      expect(isDefinitiveRefusal(e as never), JSON.stringify(e)).toBe(false);
    }
  });
});
