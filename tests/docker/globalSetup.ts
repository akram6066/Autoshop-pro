/**
 * Vitest globalSetup for the PostgreSQL 17 Docker harness: starts ONE disposable
 * container from the digest-pinned image, applies the platform setup and the full
 * migration chain once, and freezes the result as a template database. The
 * returned function removes the container (unless AUTOSHOP_PG_KEEP=1).
 */
import { PG_IMAGE_REF } from "./config";
import {
  applyChain,
  createTemplate,
  dockerAvailable,
  pinnedImageIsRunning,
  removeContainer,
  shouldKeepContainer,
  startContainer,
  waitForReady,
} from "./pgDocker";

export default async function setup(): Promise<() => void> {
  const dockerVersion = dockerAvailable();
  if (!dockerVersion) {
    throw new Error(
      "Docker is not available. The PostgreSQL 17 integration suite needs a running Docker engine " +
        "(see docs/docker-pg17-tests.md). The PGlite suites (npm run test:db) do not.",
    );
  }
  const { port } = startContainer();
  try {
    if (!pinnedImageIsRunning())
      throw new Error(
        `the container is not running the pinned image ${PG_IMAGE_REF}`,
      );
    await waitForReady();
    const { applied } = applyChain();
    createTemplate();
    console.log(
      `[docker-pg17] Docker ${dockerVersion}; ${PG_IMAGE_REF}; bound to ${port}; ${applied} migrations applied`,
    );
  } catch (e) {
    if (!shouldKeepContainer()) removeContainer();
    throw e;
  }
  return () => {
    if (!shouldKeepContainer()) removeContainer();
  };
}
