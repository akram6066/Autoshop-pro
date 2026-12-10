/**
 * Small helpers shared by the full-chain suites: run SQL as a Supabase role with
 * a given auth.uid(), and report an error instead of throwing.
 */
import type { TestDb } from "./harness";

export type DbRole = "anon" | "authenticated" | "service_role";

export interface Result<T = Record<string, unknown>> {
  rows?: T[];
  error?: string;
  code?: string;
}

export async function runAs<T = Record<string, unknown>>(
  db: TestDb,
  role: DbRole,
  uid: string | null,
  sql: string,
  params: unknown[] = [],
): Promise<Result<T>> {
  await db.asAdmin();
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [
    uid ?? "",
  ]);
  // The signed-in user's e-mail claim, as a real JWT carries it (auth.jwt() ->> 'email').
  await db.query(
    "SELECT set_config('request.jwt.claims', COALESCE((SELECT json_build_object('sub', id, 'email', email)::text FROM auth.users WHERE id = $1::uuid), ''), false)",
    [uid],
  );
  await db.exec(`SET ROLE ${role}`);
  try {
    return { rows: await db.query<T>(sql, params) };
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => undefined);
    const err = e as Error & { code?: string };
    return { error: err.message, code: err.code };
  } finally {
    await db.asAdmin();
  }
}

/** Seed auth users (the signup trigger creates their profiles). */
export async function seedUsers(
  db: TestDb,
  users: Array<[id: string, email: string | null]>,
): Promise<void> {
  await db.asAdmin();
  for (const [id, email] of users) {
    await db.query(
      "INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, $2, '{}')",
      [id, email],
    );
  }
}
