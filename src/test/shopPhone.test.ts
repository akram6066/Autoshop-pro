import { describe, expect, it } from "vitest";
import { optPhone, shopSchema } from "@/lib/validations/domain";

describe("optPhone", () => {
  it.each(["", "   ", undefined, null])("treats %j as no phone", (v) => {
    const r = optPhone.safeParse(v);
    expect(r.success).toBe(true);
    expect(r.data).toBeNull();
  });

  it.each(["0799964428", "+254 799 964 428", "0799-964-428", "(020) 123 4567"])(
    "accepts and trims %s",
    (v) => {
      expect(optPhone.parse(`  ${v}  `)).toBe(v);
    },
  );

  it.each(["abc", "12", "+", "0799 964 428 ext 5", "<script>", "1".repeat(25)])(
    "rejects %s",
    (v) => {
      expect(optPhone.safeParse(v).success).toBe(false);
    },
  );
});

describe("shopSchema", () => {
  it("keeps the phone optional so existing forms still validate", () => {
    const r = shopSchema.parse({ name: "Shop", address: "" });
    expect(r.phone).toBeNull();
  });
  it("carries a valid phone through", () => {
    expect(
      shopSchema.parse({ name: "Shop", address: "", phone: "0799964428" })
        .phone,
    ).toBe("0799964428");
  });
});
