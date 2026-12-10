import { describe, it, expect } from "vitest";
import {
  fold,
  searchTerms,
  phoneCanon,
  phoneFields,
  textMatchesAll,
  fieldsMatchAll,
  relevance,
  smartFilter,
  withFuzzyFallback,
} from "@/lib/search/smartSearch";

const match = (query: string, hay: string, fuzzy = false) =>
  textMatchesAll(searchTerms(query), hay, { fuzzy });

describe("smart search: words, order and punctuation", () => {
  it("matches words in any order", () => {
    expect(match("michelin 205/55", "Michelin Pilot Sport 205/55R16")).toBe(
      true,
    );
    expect(match("205/55 michelin", "Michelin Pilot Sport 205/55R16")).toBe(
      true,
    );
    expect(match("16 pilot michelin", "Michelin Pilot Sport 205/55R16")).toBe(
      true,
    );
  });

  it("needs every word to match", () => {
    expect(match("michelin 195", "Michelin Pilot Sport 205/55R16")).toBe(false);
    expect(match("bridgestone", "Michelin Pilot Sport 205/55R16")).toBe(false);
  });

  it("ignores case, accents and size punctuation", () => {
    expect(match("CAFE", "Café Tyre")).toBe(true);
    expect(match("205 55 16", "205/55R16")).toBe(true);
    expect(match("205-55-r16", "205/55R16")).toBe(true);
    expect(match("20555r16", "205/55R16")).toBe(true);
    expect(match("205/55 r16", "tyre 205/55R16")).toBe(true);
  });

  it("an empty query matches everything", () => {
    expect(textMatchesAll([], "anything")).toBe(true);
    expect(searchTerms("   ")).toEqual([]);
  });

  it("treats commas as spaces", () => {
    expect(searchTerms("michelin, 205/55")).toEqual(["michelin", "205/55"]);
  });

  it("fold strips accents", () => {
    expect(fold("Éclair Ñandú")).toBe("eclair nandu");
  });
});

describe("smart search: phone numbers", () => {
  it("canonicalises Kenyan formats to local form", () => {
    expect(phoneCanon("+254 712 345 678")).toBe("0712345678");
    expect(phoneCanon("254712345678")).toBe("0712345678");
    expect(phoneCanon("0712-345-678")).toBe("0712345678");
    expect(phoneCanon("712345678")).toBe("0712345678");
  });

  const stored = phoneFields("+254712345678").join(" ");
  const local = phoneFields("0712 345 678").join(" ");

  it("finds a number whichever way it is stored or typed", () => {
    for (const q of [
      "0712",
      "0712345",
      "+254712",
      "254712345",
      "712345678",
      "345 678",
    ]) {
      expect(match(q, `John ${stored}`)).toBe(true);
      expect(match(q, `John ${local}`)).toBe(true);
    }
  });

  it("does not match a different number", () => {
    expect(match("0799", `John ${stored}`)).toBe(false);
  });

  it("returns nothing for a missing phone", () => {
    expect(phoneFields(null)).toEqual([]);
  });
});

describe("smart search: typo fallback", () => {
  it("is strict by default", () => {
    expect(match("mishelin", "Michelin Pilot")).toBe(false);
  });

  it("allows one slip in words of 4+ letters when asked", () => {
    expect(match("mishelin", "Michelin Pilot", true)).toBe(true); // replace
    expect(match("michelinn", "Michelin Pilot", true)).toBe(true); // extra letter
    expect(match("michlin", "Michelin Pilot", true)).toBe(true); // missing letter
    expect(match("pliot", "Michelin Pilot", true)).toBe(true); // swap
  });

  it("allows a typo in the start of a longer word", () => {
    expect(match("bridgstone", "Bridgestone Turanza", true)).toBe(true);
  });

  it("never fuzzes short words or numbers", () => {
    expect(match("abc", "abd", true)).toBe(false);
    expect(match("20556", "20555", true)).toBe(false);
  });

  it("withFuzzyFallback only goes fuzzy when strict finds nothing", () => {
    const items = ["Michelin", "Michigan"];
    const test = (i: string, o: { fuzzy?: boolean }) =>
      textMatchesAll(["michelin"], i, o);
    expect(withFuzzyFallback(items, true, test)).toEqual(["Michelin"]);
    const test2 = (i: string, o: { fuzzy?: boolean }) =>
      textMatchesAll(["mishelin"], i, o);
    expect(withFuzzyFallback(items, true, test2)).toEqual(["Michelin"]);
  });
});

describe("smart search: ranking", () => {
  it("scores a name that starts with the query above one that contains it", () => {
    const t = searchTerms("pilot");
    expect(relevance(t, "Pilot Sport")).toBeGreaterThan(
      relevance(t, "Michelin Pilot Sport"),
    );
    expect(relevance(t, "Michelin Pilot Sport")).toBeGreaterThan(
      relevance(t, "Michelin Copilot"),
    );
  });

  it("ranks a size query ignoring punctuation", () => {
    const t = searchTerms("205/55");
    expect(relevance(t, "205/55R16 Michelin")).toBeGreaterThan(
      relevance(t, "Michelin 205/55R16"),
    );
  });

  it("does not turn a short 254-prefixed number into a phone search", () => {
    // 25440 is a plausible size fragment, not a partial +254 number.
    expect(match("25440", "tyre 040")).toBe(false);
    expect(match("254712", "John 0712345678")).toBe(true);
  });

  it("smartFilter filters, ranks and keeps original order on ties", () => {
    const people = [
      { name: "Anna Wanjiru", phone: "0711000111" },
      { name: "Wanjiru Kamau", phone: "0722000222" },
      { name: "Peter Njoroge", phone: "+254733000333" },
    ];
    const out = smartFilter(
      people,
      "wanjiru",
      (p) => [p.name, ...phoneFields(p.phone)],
      (p) => p.name,
    );
    expect(out.map((p) => p.name)).toEqual(["Wanjiru Kamau", "Anna Wanjiru"]);

    const byPhone = smartFilter(
      people,
      "+254733",
      (p) => [p.name, ...phoneFields(p.phone)],
      (p) => p.name,
    );
    expect(byPhone.map((p) => p.name)).toEqual(["Peter Njoroge"]);

    const byTwo = smartFilter(
      people,
      "peter 0733",
      (p) => [p.name, ...phoneFields(p.phone)],
      (p) => p.name,
    );
    expect(byTwo.map((p) => p.name)).toEqual(["Peter Njoroge"]);
  });

  it("smartFilter with no query returns everything unchanged", () => {
    expect(
      smartFilter(
        ["b", "a"],
        "  ",
        (x) => [x],
        (x) => x,
      ),
    ).toEqual(["b", "a"]);
  });

  it("fieldsMatchAll skips empty fields", () => {
    expect(fieldsMatchAll(["x"], [null, undefined, "", "x"])).toBe(true);
  });
});
