import { z } from "zod";

/**
 * Postgres-compatible UUID check: any 8-4-4-4-12 hex string.
 *
 * Zod v4's `.uuid()` enforces RFC 4122 version/variant bits, which rejects
 * valid Postgres `uuid` values such as the seed IDs
 * (`aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa`, `a0000000-0000-0000-0000-000000000001`).
 */
export const PG_UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const pgUuid = (message = "Invalid ID") =>
  z.string({ error: message }).regex(PG_UUID_REGEX, message);
