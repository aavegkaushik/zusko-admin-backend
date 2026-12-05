import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function markCloudflareWorkerRuntime() {
  globalThis.__CLOUDFLARE_WORKER__ = true;
}

export function isCloudflareWorker() {
  if (globalThis.__CLOUDFLARE_WORKER__ === true) return true;
  if (process?.env?.CF_WORKER === "1" || process?.env?.CLOUDFLARE_WORKER === "true") {
    return true;
  }
  if (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  ) {
    return true;
  }
  return false;
}

/**
 * Mirrors Worker string env bindings/secrets onto `process.env`.
 */
export function syncProcessEnvFromWorkerEnv(workerEnv) {
  if (!workerEnv || typeof workerEnv !== "object") return;
  if (!globalThis.process) globalThis.process = { env: {} };
  if (!globalThis.process.env) globalThis.process.env = {};

  for (const [rawKey, value] of Object.entries(workerEnv)) {
    if (typeof value !== "string") continue;
    const key = rawKey.trim();
    if (!key) continue;
    const normalizedVal =
      key === "MONGO_URI" || key === "MONGODB_URI" || key.endsWith("_URI")
        ? value.trim()
        : value;
    globalThis.process.env[key] = normalizedVal;
  }
}

/**
 * Safely resolves module directory across native ESM Node and bundled Workers.
 */
export function getModuleDir(metaUrl) {
  try {
    if (typeof metaUrl === "string" && metaUrl.startsWith("file://")) {
      return path.dirname(fileURLToPath(metaUrl));
    }
  } catch {
    // Fall back to process.cwd() in bundled isolate runtimes
  }
  return typeof process?.cwd === "function" ? process.cwd() : "/";
}

/**
 * Resolves writable uploads root directory (local ./uploads in Node, /tmp in Workers).
 */
export function getUploadsBaseDir() {
  if (isCloudflareWorker()) {
    return path.join(os.tmpdir(), "zusko-uploads");
  }
  return path.resolve(process.cwd(), "uploads");
}
