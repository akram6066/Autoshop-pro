/**
 * Configuration of the PostgreSQL 17 Docker integration harness.
 *
 * The image is pinned by DIGEST (the multi-arch index digest of
 * supabase/postgres:17.6.1.066), never by a moving tag, so every machine and CI
 * run tests the same PostgreSQL build and the same Supabase roles / default
 * privileges. To upgrade: pull the new tag, copy its index digest from
 * `docker images --digests`, and change PG_IMAGE_DIGEST in one reviewed commit.
 *
 * Safety: the container is disposable, has a throwaway random password, and its
 * port is published on 127.0.0.1 ONLY. Nothing here reads production
 * credentials, connection strings or data.
 */
export const PG_IMAGE_REPO = "supabase/postgres";
export const PG_IMAGE_TAG_HINT = "17.6.1.066"; // informational only; the digest below is what runs
export const PG_IMAGE_DIGEST =
  "sha256:0d16f6b3441ecf21318b0b45fce78ffb6a469dd141119ebfd4810088f417a857";
export const PG_IMAGE_REF = `${PG_IMAGE_REPO}@${PG_IMAGE_DIGEST}`;

/** Fixed name so a crashed run's container is found and removed by the next run. */
export const CONTAINER =
  process.env.AUTOSHOP_PG_CONTAINER ?? "autoshop-pg17-test";
export const CONTAINER_LABEL = "autoshop-docker-tests=1";

/** Database that receives the full migration chain; per-suite databases copy it. */
export const CHAIN_DB = "postgres";
export const TEMPLATE_DB = "autoshop_tpl";

/** Set AUTOSHOP_PG_KEEP=1 to leave the container running after the run (debugging). */
export const KEEP_CONTAINER = process.env.AUTOSHOP_PG_KEEP === "1";
