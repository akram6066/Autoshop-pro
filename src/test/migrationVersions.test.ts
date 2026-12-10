import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const files = readdirSync(
  resolve(__dirname, "../../supabase/migrations"),
).filter((f) => f.endsWith(".sql"));

describe("supabase migration files", () => {
  it("every file is <digits>_<snake_case>.sql", () => {
    expect(files.filter((f) => !/^\d+_[a-z0-9_]+\.sql$/.test(f))).toEqual([]);
  });

  // `supabase db push` records each file's numeric prefix as its primary key, so two files
  // sharing a prefix cannot both be applied.
  it("no two files share a version prefix", () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const f of files) {
      const v = f.split("_")[0];
      if (seen.has(v)) dupes.push(`${seen.get(v)} and ${f}`);
      else seen.set(v, f);
    }
    expect(dupes).toEqual([]);
  });
});
