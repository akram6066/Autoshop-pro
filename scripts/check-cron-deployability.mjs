#!/usr/bin/env node
/**
 * Are the Vercel Cron routes DEPLOYABLE from what is committed?
 *
 * Why this exists (phase 4 review F1): the unit tests (src/test/cronRoutes.test.ts)
 * import the WORKING TREE. Vercel deploys what is COMMITTED (and cron jobs run only on
 * production deployments). A route that only exists as uncommitted changes, or that
 * imports an untracked helper, passes the tests and still 405s / fails to build in
 * production. Vercel Cron sends HTTP GET with `Authorization: Bearer $CRON_SECRET`
 * (https://vercel.com/docs/schedules/handle-runs), so the committed route must export GET.
 *
 * For every path in vercel.json "crons" this checks, against git HEAD:
 *   1. the route file is tracked and HEAD's version exports GET;
 *   2. HEAD's version checks CRON_SECRET (directly or via an imported helper);
 *   3. every local module the route imports (transitively, "@/..." and relative) is
 *      tracked, i.e. present in HEAD.
 * It is READ-ONLY (git ls-files / git show). It does not connect to anything.
 * Exit code 1 when anything is wrong. Run:  node scripts/check-cron-deployability.mjs
 *
 * With --worktree it instead LISTS the files (routes and everything they import) that
 * are modified or untracked, i.e. what must be committed together for the working-tree
 * version of the routes to ship. Information only (exit 0); it commits nothing.
 *
 * It cannot tell whether CRON_SECRET is set in Vercel, whether the deployment is
 * current, or whether pg_cron is installed: those are dashboard / SQL Editor checks
 * (docs/production-verification-phase4.md).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, posix } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const tracked = new Set(git("ls-files").split("\n").filter(Boolean));
const headSource = (p) => {
  try {
    return git("show", `HEAD:${p}`);
  } catch {
    return null;
  }
};

const WORKTREE = process.argv.includes("--worktree");
const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
const crons = vercel.crons ?? [];
const problems = [];

const EXTS = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
function resolveLocal(spec, fromFile) {
  const base = spec.startsWith("@/") ? posix.join("src", spec.slice(2)) : posix.join(dirname(fromFile), spec);
  for (const e of EXTS) if (existsSync(base + e) && (base + e).match(/\.(ts|tsx)$/)) return base + e;
  return null;
}
function localImports(file, src) {
  const out = [];
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["'](@\/[^"']+|\.{1,2}\/[^"']+)["']/g)) {
    const r = resolveLocal(m[1], file);
    if (r) out.push(r);
  }
  return out;
}

if (WORKTREE) {
  const needed = new Set();
  const modified = new Set(git("diff", "--name-only").split("\n").filter(Boolean));
  for (const { path: urlPath } of crons) {
    const queue = [posix.join("src/app", urlPath, "route.ts")];
    const seen = new Set();
    while (queue.length) {
      const f = queue.pop();
      if (seen.has(f) || !existsSync(f)) continue;
      seen.add(f);
      if (!tracked.has(f)) needed.add(`untracked  ${f}`);
      else if (modified.has(f)) needed.add(`modified   ${f}`);
      for (const d of localImports(f, readFileSync(f, "utf8"))) queue.push(d);
    }
  }
  console.log("Files to commit together for the working-tree cron routes to ship:");
  for (const n of [...needed].sort()) console.log("  " + n);
  process.exit(0);
}

for (const { path: urlPath, schedule } of crons) {
  const file = posix.join("src/app", urlPath, "route.ts");
  const label = `${urlPath} (${schedule})`;
  if (!existsSync(file)) {
    problems.push(`${label}: route file ${file} does not exist`);
    continue;
  }
  if (!tracked.has(file)) problems.push(`${label}: ${file} is NOT tracked by git`);
  const head = headSource(file);
  if (head === null) problems.push(`${label}: ${file} is not in HEAD`);
  else if (!/export\s+(async\s+function\s+GET|const\s+GET\b)/.test(head)) {
    const exported = [...head.matchAll(/export\s+(?:async\s+function|const)\s+(\w+)/g)].map((m) => m[1]).join(", ") || "nothing";
    problems.push(`${label}: HEAD's ${file} exports ${exported}, not GET: Vercel Cron sends GET, so it would answer 405`);
  }

  // transitive local imports, from the committed source when there is one
  const seen = new Set();
  const queue = [file];
  let checksSecret = false;
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = headSource(f) ?? (existsSync(f) ? readFileSync(f, "utf8") : "");
    if (/CRON_SECRET/.test(src)) checksSecret = true;
    if (f !== file && !tracked.has(f)) problems.push(`${label}: imported file ${f} is NOT tracked by git`);
    else if (f !== file && headSource(f) === null) problems.push(`${label}: imported file ${f} is not in HEAD`);
    for (const dep of localImports(f, src)) queue.push(dep);
  }
  if (!checksSecret) problems.push(`${label}: no CRON_SECRET check found in HEAD's route or its imports`);
  console.log(`${problems.some((p) => p.startsWith(label)) ? "FAIL" : "ok  "}  ${label}  (${seen.size} local files examined)`);
}

if (problems.length) {
  console.log(`\n${problems.length} problem(s):`);
  for (const p of problems) console.log(`  - ${p}`);
  console.log("\nCommit these files together before relying on the schedule; then confirm in the Vercel dashboard (Cron Jobs tab + logs) and that CRON_SECRET is set.");
  process.exit(1);
}
console.log("\nCommitted code looks deployable. Still unverified: CRON_SECRET in Vercel, the live deployment, Vercel Cron history, pg_cron.");
