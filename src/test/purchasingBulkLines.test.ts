import { describe, expect, it } from "vitest";
import { buildPickerOptions } from "@/lib/purchasing/productPicker";
import {
  addableRows,
  matchBulkRows,
  readBulkTable,
  type RawBulkRow,
} from "@/lib/purchasing/bulkLines";

const products = [
  {
    id: "p1",
    name: "Michelin Pilot",
    sku: "ABC1",
    category: "Tyres",
    size: "205/55R16",
  },
  {
    id: "p2",
    name: "Michelin Pilot",
    sku: "ABC12",
    category: "Tyres",
    size: "225/45R17",
  },
  {
    id: "p3",
    name: "Amaron Hi-Life",
    sku: "AMR-1",
    category: "Batteries",
    size: "55B24L",
  },
  { id: "p4", name: "Shared Tyre", sku: "SH", category: "Tyres", size: null },
  {
    id: "p5",
    name: "Old Tyre",
    sku: "OLD",
    category: "Tyres",
    size: "1",
    is_archived: true,
  },
];
const variants = [
  { id: "v1", product_id: "p4", size: "175/70R13", sku: null },
  { id: "v2", product_id: "p4", size: "185/65R14", sku: null },
];
const options = buildPickerOptions(products, variants);
const row = (o: Partial<RawBulkRow>): RawBulkRow => ({
  rowNo: 1,
  sku: "",
  name: "",
  size: "",
  quantity: "1",
  cost: "",
  ...o,
});

describe("readBulkTable", () => {
  it("uses a header row when it names at least two known columns, in any order", () => {
    const r = readBulkTable([
      ["Cost", "Qty", "SKU"],
      ["6,000", "4", "abc1"],
    ]);
    expect(r.usedHeader).toBe(true);
    expect(r.rows[0]).toMatchObject({
      sku: "abc1",
      quantity: "4",
      cost: "6,000",
    });
  });
  it("without a header the order is SKU, Qty, Cost", () => {
    const r = readBulkTable([
      ["ABC1", "4", "6000"],
      ["", "", ""],
    ]);
    expect(r.usedHeader).toBe(false);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      rowNo: 1,
      sku: "ABC1",
      quantity: "4",
      cost: "6000",
    });
  });
});

describe("matchBulkRows", () => {
  it("matches a SKU exactly, case-insensitive, never by 'contains'", () => {
    const [a] = matchBulkRows([row({ sku: "abc1", cost: "100" })], options);
    expect(a.option?.productId).toBe("p1");
    expect(a.status).toBe("ok");
    expect(
      matchBulkRows([row({ sku: "ABC", cost: "1" })], options)[0].status,
    ).toBe("not_found");
  });
  it("a SKU shared by several sizes is ambiguous unless name/size narrows it to one", () => {
    expect(
      matchBulkRows([row({ sku: "SH", cost: "1" })], options)[0].status,
    ).toBe("ambiguous");
    const r = matchBulkRows(
      [row({ sku: "SH", name: "Shared Tyre", size: "185/65R14", cost: "1" })],
      options,
    )[0];
    expect(r.status).toBe("ok");
    expect(r.option?.variantId).toBe("v2");
  });
  it("falls back to exact name + size, and an archived product never matches", () => {
    expect(
      matchBulkRows(
        [row({ name: "amaron  hi-life", size: "55b24l", cost: "1" })],
        options,
      )[0].option?.productId,
    ).toBe("p3");
    expect(
      matchBulkRows([row({ sku: "OLD", cost: "1" })], options)[0].status,
    ).toBe("not_found");
    expect(matchBulkRows([row({})], options)[0].status).toBe("not_found");
  });
  it("rejects a bad quantity or cost with a reason, never guessing", () => {
    for (const quantity of ["", "0", "2.5", "-1", "abc"]) {
      expect(
        matchBulkRows([row({ sku: "ABC1", quantity, cost: "1" })], options)[0]
          .status,
      ).toBe("invalid");
    }
    expect(
      matchBulkRows([row({ sku: "ABC1", cost: "12abc" })], options)[0].status,
    ).toBe("invalid");
  });
  it("accepts thousands separators in cost", () => {
    expect(
      matchBulkRows([row({ sku: "ABC1", cost: "1,250,500.50" })], options)[0]
        .cost,
    ).toBe("1250500.50");
  });
  it("a blank cost is filled from the supplier's last price, else flagged needs_cost", () => {
    const last = { "p1|": 5555 };
    const a = matchBulkRows([row({ sku: "ABC1" })], options, last)[0];
    expect(a).toMatchObject({ status: "ok", cost: "5555" });
    const b = matchBulkRows([row({ sku: "AMR-1" })], options, last)[0];
    expect(b).toMatchObject({ status: "needs_cost", cost: "" });
  });
  it("the same item twice is merged when the cost agrees, and flagged when it differs", () => {
    const merged = matchBulkRows(
      [
        row({ rowNo: 1, sku: "ABC1", quantity: "2", cost: "100" }),
        row({ rowNo: 2, sku: "ABC1", quantity: "3", cost: "100" }),
      ],
      options,
    );
    const lines = addableRows(merged);
    expect(lines).toHaveLength(1);
    expect(lines[0].quantity).toBe(5);
    const conflict = matchBulkRows(
      [
        row({ rowNo: 1, sku: "ABC1", cost: "100" }),
        row({ rowNo: 2, sku: "ABC1", cost: "200" }),
      ],
      options,
    );
    expect(conflict[1].status).toBe("conflict");
    expect(addableRows(conflict)).toHaveLength(1);
  });
  it("only matched, unblocked rows become lines", () => {
    const res = matchBulkRows(
      [
        row({ rowNo: 1, sku: "ABC1", cost: "1" }),
        row({ rowNo: 2, sku: "NOPE", cost: "1" }),
        row({ rowNo: 3, sku: "AMR-1" }),
      ],
      options,
    );
    expect(addableRows(res).map((r) => r.rowNo)).toEqual([1, 3]);
  });
});
