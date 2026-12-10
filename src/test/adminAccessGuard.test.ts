/**
 * Structural guard for the platform-admin area. These checks read the source, so a future
 * admin action or page that forgets its permission check, or a client component that reaches
 * the privileged modules, fails CI instead of shipping.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const ADMIN = join(SRC, "app", "admin");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const read = (p: string) => readFileSync(p, "utf8");
const rel = (p: string) => relative(SRC, p).replace(/\\/g, "/");

/** Exported async functions of a server-actions file with their bodies. */
function exportedActions(source: string): { name: string; body: string }[] {
  const re = /export async function (\w+)\s*\(/g;
  const starts: { name: string; at: number }[] = [];
  for (let m = re.exec(source); m; m = re.exec(source)) {
    starts.push({ name: m[1], at: m.index });
  }
  return starts.map((s, i) => ({
    name: s.name,
    body: source.slice(s.at, starts[i + 1]?.at ?? source.length),
  }));
}

const allFiles = walk(ADMIN);
const actionFiles = allFiles.filter((f) => /_actions\.ts$/.test(f));
const pageFiles = allFiles.filter((f) => /[\\/]page\.tsx$/.test(f));

describe("admin access guard", () => {
  it("finds the admin actions and pages (guard is not vacuous)", () => {
    expect(actionFiles.length).toBeGreaterThanOrEqual(5);
    expect(pageFiles.length).toBeGreaterThanOrEqual(7);
  });

  it.each(actionFiles.map((f) => [rel(f), f]))(
    "%s: every exported action requires a permission",
    (_name, file) => {
      const actions = exportedActions(read(file));
      expect(actions.length).toBeGreaterThan(0);
      for (const a of actions) {
        expect(a.body, `${a.name} must call requirePermission(...)`).toMatch(
          /requirePermission\(\s*"[a-z_]+\.[a-z_]+"\s*\)/,
        );
      }
    },
  );

  it.each(pageFiles.map((f) => [rel(f), f]))(
    "%s: the page checks a permission",
    (name, file) => {
      // /admin (the redirect-only index) has no data to protect.
      if (name === "app/admin/page.tsx") return;
      expect(read(file)).toMatch(
        /requirePermissionPage\(\s*"[a-z_]+\.[a-z_]+"\s*\)/,
      );
    },
  );

  it("no 'use client' file imports the privileged server modules", () => {
    const privileged = /@\/lib\/admin\/(db|audit|require-admin|logger)"/;
    const offenders = walk(SRC)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !/[\\/]test[\\/]/.test(f))
      .filter((f) => /^\s*["']use client["']/m.test(read(f).slice(0, 200)))
      .filter((f) => privileged.test(read(f)))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("privileged modules are marked server-only", () => {
    for (const f of ["db", "audit", "require-admin", "logger"]) {
      expect(read(join(SRC, "lib", "admin", `${f}.ts`)), f).toMatch(
        /import "server-only"/,
      );
    }
  });

  it("only the permission module and the role-aware code decide roles (no is_admin gate in admin code)", () => {
    const offenders = allFiles
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => /\.is_admin\b|\bis_admin:/.test(read(f)))
      .map(rel);
    // The only is_admin reads allowed in admin code are display-only fields from the RPC payload.
    expect(offenders.every((o) => /users\//.test(o))).toBe(true);
  });
});
