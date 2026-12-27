// Lazily-built readers for the credentialed sources.
//
// Module-level caches so a refresh survives the request that warmed it. Each
// source is independent: restic being down does not stop the NAS panel, and
// neither stops the page. Caches are keyed by host id so each host has its own
// TTL and single-flight; the NAS panel is shared (one NAS share).

import { createCache } from "./cache.js";
import { config, defaultHostId, getHostConfig } from "./config.js";
import { readContents, groupContents, readContainerNames } from "./contents.js";
import { createCoverageReader } from "./coverage.js";
import { listNasSnapshots, snapshotSize } from "./nas.js";
import {
  listSnapshots,
  lsSnapshotJson,
  repoStats,
  resticVersion,
} from "./restic.js";

const resticCaches = new Map();
const snapshotListCaches = new Map();
const contentsCaches = new Map();
const coverageCaches = new Map();
let nasCache;

function resolveConfig(hostId) {
  if (hostId === undefined || hostId === null || hostId === "") {
    return config();
  }
  const cfg = getHostConfig(hostId);
  if (!cfg) throw new Error(`unknown host: ${hostId}`);
  return cfg;
}

function hostKey(cfg) {
  return cfg.hostId ?? defaultHostId();
}

/** One refresh does snapshots + stats + version; they are all one repo visit. */
export function getRestic(hostId) {
  const cfg = resolveConfig(hostId);
  const key = hostKey(cfg);
  if (!resticCaches.has(key)) {
    resticCaches.set(
      key,
      createCache({
        name: `restic:${key}`,
        ttlMs: cfg.cacheTtlMs,
        loader: async () => {
          const [snapshots, stats, version] = await Promise.all([
            listSnapshots(cfg),
            repoStats(cfg),
            resticVersion(cfg).catch(() => null),
          ]);
          return { snapshots, stats, version };
        },
      }),
    );
  }
  return resticCaches.get(key).get();
}

/**
 * Snapshot times only — one cheap `snapshots --json`, no stats walk.
 *
 * The tile needs the recovery horizon (oldest snapshot) on every poll, and
 * `getRestic()` would drag the 20-second stats scan in with it. Separate cache,
 * separate process, same TTL rule.
 */
export function getSnapshotList(hostId) {
  const cfg = resolveConfig(hostId);
  const key = hostKey(cfg);
  if (!snapshotListCaches.has(key)) {
    snapshotListCaches.set(
      key,
      createCache({
        name: `snapshot-list:${key}`,
        ttlMs: cfg.cacheTtlMs,
        loader: async () => {
          const snapshots = await listSnapshots(cfg);
          const times = snapshots
            .map((snap) => snap.time)
            .filter(Boolean)
            .sort();
          return {
            count: snapshots.length,
            oldest: times[0] ?? null,
            newest: times.at(-1) ?? null,
          };
        },
      }),
    );
  }
  return snapshotListCaches.get(key).get();
}

export function getNasSnapshots() {
  if (!nasCache) {
    const cfg = config();
    nasCache = createCache({
      name: "nas",
      ttlMs: cfg.cacheTtlMs,
      loader: async () => {
        const snapshots = await listNasSnapshots(cfg);
        // `snapsize` is one SSH round-trip per snapshot. With the 512-snapshot
        // cap that is 512 round-trips per refresh, so only the newest few carry
        // a size; the rest render without one.
        const newest = snapshots.slice(-12);
        const sized = await Promise.all(
          newest.map(async (snap) => {
            try {
              return { ...snap, size: await snapshotSize(snap.name, cfg) };
            } catch {
              return { ...snap, size: null };
            }
          }),
        );
        const byName = new Map(sized.map((s) => [s.name, s]));
        return snapshots.map(
          (snap) => byName.get(snap.name) ?? { ...snap, size: null },
        );
      },
    });
  }
  return nasCache.get();
}

export function getContents(hostId) {
  const cfg = resolveConfig(hostId);
  const key = hostKey(cfg);
  if (!contentsCaches.has(key)) {
    contentsCaches.set(
      key,
      createCache({
        name: `contents:${key}`,
        ttlMs: cfg.cacheTtlMs,
        loader: async () => {
          const root = cfg.backupDir;
          const contents = readContents(root);
          return {
            ...contents,
            groups: groupContents(contents),
            containers: readContainerNames(root),
          };
        },
      }),
    );
  }
  return contentsCaches.get(key).get();
}

/**
 * Snapshot coverage — a different measurement from `getContents()`.
 *
 * `getContents()` reads the staging tree on the host and is paired with counts
 * from the pipeline state file. This reads the snapshot itself with `restic ls`,
 * limited to the /srv/datasets subtree the page renders. The report is
 * persisted and revalidated in the background, so a page view does not wait for
 * the walk; the cache's single-flight and stale-while-error behaviour keep the
 * page from 500ing while restic or the NAS is down.
 */
export function getCoverage(hostId) {
  const cfg = resolveConfig(hostId);
  const key = hostKey(cfg);
  if (!coverageCaches.has(key)) {
    coverageCaches.set(
      key,
      createCoverageReader({
        ttlMs: cfg.coverageTtlMs,
        timeoutMs: cfg.coverageTimeoutMs,
        maxBuffer: cfg.coverageLsMaxBufferBytes,
        manifestPath: cfg.coverageManifestPath,
        cachePath: cfg.coverageCachePath,
        loadSnapshotList: () => listSnapshots(cfg),
        ls: (snapshotId, path, options = {}) =>
          lsSnapshotJson(snapshotId, path, { ...options, cfg }),
      }),
    );
  }
  return coverageCaches.get(key).get();
}

/** Tests only. */
export function resetSourceCaches() {
  resticCaches.clear();
  snapshotListCaches.clear();
  contentsCaches.clear();
  coverageCaches.clear();
  nasCache = undefined;
}
