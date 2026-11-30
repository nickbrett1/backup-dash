// A cache that survives the process.
//
// Same contract as ./cache.js — `get()` never rejects, and a failed refresh
// leaves the previous value in place flagged `degraded` — plus two things that
// the in-memory cache cannot do for a slow source:
//
//   * write-through. The last good value is stored on disk, so a restart does
//     not empty the cache. Watchtower recreates this container on every deploy,
//     and coverage used to cost the first visitor after each one a full rebuild.
//   * stale-while-revalidate. A stale value is returned at once and the rebuild
//     runs behind the request instead of in front of it. Only a cold cache with
//     nothing stored (the very first run) blocks.
//
// Callers must treat the returned value as possibly one snapshot behind: the
// report carries the snapshot it was measured in, and a refresh replaces it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const STORAGE_VERSION = 1;

/**
 * Replace the file atomically: write a sibling temp file, then rename. A reader
 * (or a killed container) therefore never sees a half-written JSON document.
 */
function defaultWriteText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function createPersistedCache({
  name,
  ttlMs = 60_000,
  loader,
  path = null,
  now = () => Date.now(),
  readText = readFileSync,
  writeText = defaultWriteText,
}) {
  let value;
  let asOf = null; // ISO string, as ./cache.js reports it
  let asOfMs = 0; // the same instant, for arithmetic and storage
  let expiresAt = 0;
  let lastError = null;
  let hydrated = false;
  let inFlight = null;

  function ok(extra = {}) {
    return { name, value, asOf, degraded: false, error: null, ...extra };
  }

  function failed() {
    return { name, value, asOf, degraded: true, error: lastError };
  }

  /** Load the stored value once. A missing or corrupt file is simply a cold cache. */
  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    if (!path) return;
    try {
      const stored = JSON.parse(readText(path, "utf8"));
      if (!stored || stored.version !== STORAGE_VERSION) return;
      if (typeof stored.asOfMs !== "number") return;
      value = stored.value;
      asOfMs = stored.asOfMs;
      asOf = new Date(asOfMs).toISOString();
      // Deliberately expired unless it is still inside its TTL: a restored
      // value is served immediately and refreshed behind the request.
      expiresAt = asOfMs + ttlMs;
    } catch {
      // Absent, unreadable or not JSON: start cold rather than fail.
    }
  }

  function persist() {
    if (!path || value === undefined) return;
    try {
      writeText(
        path,
        JSON.stringify({ version: STORAGE_VERSION, asOfMs, value }),
      );
    } catch {
      // An unwritable cache is a missed optimisation, never a failed request.
    }
  }

  async function refresh() {
    const startedAt = now();
    try {
      const next = await loader();
      value = next;
      asOfMs = startedAt;
      asOf = new Date(startedAt).toISOString();
      expiresAt = now() + ttlMs;
      lastError = null;
      persist();
      return ok();
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      return failed();
    } finally {
      inFlight = null;
    }
  }

  function startRefresh() {
    if (!inFlight) inFlight = refresh();
    return inFlight;
  }

  return {
    name,

    async get() {
      hydrate();

      if (value !== undefined && now() < expiresAt) return ok();

      if (value !== undefined) {
        // Stale but usable: answer now, rebuild behind the request. A previous
        // refresh failure is reported until a refresh succeeds.
        startRefresh();
        return lastError === null
          ? ok({ refreshing: true })
          : { ...failed(), refreshing: true };
      }

      // Nothing stored at all: this is the one case that must block.
      return startRefresh();
    },

    /** Await the in-flight rebuild, if any. Tests use this; pages never do. */
    async settled() {
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          // refresh() does not throw; belt and braces for a future refactor.
        }
      }
    },

    peek() {
      return ok();
    },

    reset() {
      value = undefined;
      asOf = null;
      asOfMs = 0;
      expiresAt = 0;
      lastError = null;
      hydrated = false;
      inFlight = null;
    },
  };
}
