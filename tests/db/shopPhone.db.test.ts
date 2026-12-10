/** 20261211100000_shop_phone.sql: the optional shop phone number. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ID, TestDb } from "./harness";
import { fullChainDb } from "./fullChain";
import { runAs, seedUsers } from "./roleHelpers";

const O = ID(9851),
  S = ID(9852),
  OB = ID(9853);
const A = ID(9860),
  B = ID(9861);
let db: TestDb;

const phone = async (shop = A) => {
  await db.asAdmin();
  return (
    await db.query<{ phone: string | null }>(
      "SELECT phone FROM public.shops WHERE id = $1",
      [shop],
    )
  )[0].phone;
};
const setPhone = (
  who: string | null,
  p: string | null,
  role: "authenticated" | "anon" | "service_role" = "authenticated",
  shop = A,
) =>
  runAs<{ r: string | null }>(
    db,
    role,
    who,
    "SELECT public.set_shop_phone($1, $2) AS r",
    [shop, p],
  );

beforeAll(async () => {
  db = await fullChainDb();
  await seedUsers(db, [
    [O, "o@t.test"],
    [S, "s@t.test"],
    [OB, "ob@t.test"],
  ]);
  await db.asAdmin();
  await db.query(
    "INSERT INTO public.shops (id, name) VALUES ($1,'A'),($2,'B')",
    [A, B],
  );
  await db.query(
    "INSERT INTO public.shop_members (shop_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'staff'),($4,$5,'owner')",
    [A, O, S, B, OB],
  );
});
afterAll(async () => {
  await db?.close?.();
});

describe("default", () => {
  it("a shop created without a phone has none", async () => {
    expect(await phone()).toBeNull();
  });
});

describe("who can change it", () => {
  it("the owner can set it, and the RPC returns the stored value", async () => {
    const r = await setPhone(O, "+254 799 964 428");
    expect(r.error).toBeUndefined();
    expect(r.rows?.[0].r).toBe("+254 799 964 428");
    expect(await phone()).toBe("+254 799 964 428");
  });

  it("staff, another shop's owner and anon are refused, and nothing changes", async () => {
    expect((await setPhone(S, "0700000000")).error).toMatch(/Only owners/);
    expect((await setPhone(OB, "0700000000")).error).toMatch(/Only owners/);
    expect((await setPhone(null, "0700000000", "anon")).error).toBeDefined();
    expect(await phone()).toBe("+254 799 964 428");
  });

  it("clients cannot write shops directly", async () => {
    await runAs(
      db,
      "authenticated",
      O,
      "UPDATE public.shops SET phone = '0711111111' WHERE id = $1",
      [A],
    );
    expect(await phone()).toBe("+254 799 964 428");
    await db.asAdmin();
    const priv = await db.query<{ t: boolean; c: boolean; a: boolean }>(
      `SELECT has_table_privilege('authenticated','public.shops','UPDATE') AS t,
              has_column_privilege('authenticated','public.shops','phone','UPDATE') AS c,
              has_function_privilege('anon','public.set_shop_phone(uuid, text)','EXECUTE') AS a`,
    );
    expect(priv[0]).toEqual({ t: false, c: false, a: false });
  });
});

describe("validation", () => {
  it.each(["abc", "12", "+", "0799 964 428 ext 5", "<script>", "1".repeat(25)])(
    "refuses %s",
    async (bad) => {
      expect((await setPhone(O, bad)).error).toBeDefined();
      expect(await phone()).toBe("+254 799 964 428");
    },
  );

  it.each(["0799964428", "+254799964428", "0799-964-428", "(020) 123 4567"])(
    "accepts %s",
    async (ok) => {
      const r = await setPhone(O, ok);
      expect(r.error).toBeUndefined();
      expect(await phone()).toBe(ok);
    },
  );

  it("blank or null clears it", async () => {
    expect((await setPhone(O, "   ")).error).toBeUndefined();
    expect(await phone()).toBeNull();
    await setPhone(O, "0799964428");
    expect((await setPhone(O, null)).error).toBeUndefined();
    expect(await phone()).toBeNull();
  });

  it("the table itself rejects a bad value even for the admin role", async () => {
    await db.asAdmin();
    await expect(
      db.query("UPDATE public.shops SET phone = 'not a phone' WHERE id = $1", [
        A,
      ]),
    ).rejects.toThrow(/shops_phone_format/);
  });
});

describe("update_shop_details (Settings > Shop)", () => {
  const upd = (
    who: string | null,
    name: string,
    address: string | null,
    phoneArg: string | null,
    role: "authenticated" | "anon" = "authenticated",
  ) =>
    runAs<{
      r: { name: string; address: string | null; phone: string | null };
    }>(
      db,
      role,
      who,
      "SELECT public.update_shop_details($1, $2, $3, $4) AS r",
      [A, name, address, phoneArg],
    );

  it("the owner saves name, address and phone together and gets the row back", async () => {
    const r = await upd(O, "  New Name ", " Mombasa Rd ", "0799964428");
    expect(r.error).toBeUndefined();
    expect(r.rows?.[0].r).toMatchObject({
      name: "New Name",
      address: "Mombasa Rd",
      phone: "0799964428",
    });
    expect(await phone()).toBe("0799964428");
  });

  it("blank address and phone become null", async () => {
    const r = await upd(O, "Shop", "  ", "");
    expect(r.rows?.[0].r).toMatchObject({ address: null, phone: null });
  });

  it("staff, another shop's owner and anon are refused, and nothing changes", async () => {
    await upd(O, "Keep", null, "0799964428");
    expect((await upd(S, "Hack", null, null)).error).toMatch(/Only owners/);
    expect((await upd(OB, "Hack", null, null)).error).toMatch(/Only owners/);
    expect((await upd(null, "Hack", null, null, "anon")).error).toBeDefined();
    await db.asAdmin();
    const row = await db.query<{ name: string }>(
      "SELECT name FROM public.shops WHERE id = $1",
      [A],
    );
    expect(row[0].name).toBe("Keep");
  });

  it.each([
    ["", "name"],
    ["x".repeat(201), "name"],
  ])("refuses a bad name (%#)", async (name) => {
    expect((await upd(O, name, null, null)).error).toBeDefined();
  });

  it("refuses a bad phone and leaves the shop unchanged", async () => {
    await upd(O, "Stable", null, "0799964428");
    expect((await upd(O, "Changed", null, "abc")).error).toMatch(/valid phone/);
    await db.asAdmin();
    const row = await db.query<{ name: string }>(
      "SELECT name FROM public.shops WHERE id = $1",
      [A],
    );
    expect(row[0].name).toBe("Stable");
  });
});
