import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoverageReader } from "../src/lib/coverage.js";
import { createPersistedCache } from "../src/lib/persisted-cache.js";

const SNAPSHOT = { id: "bbb", short_id: "bbb", time: "2026-11-29T08:45:00Z" };
const DATASET_FILE = 8_000_000_000;

const LS_OUTPUT = [
  { path: "/srv/datasets", type: "dir" },
  { path: "/srv/datasets/a", type: "dir" },
  { path: "/srv/datasets/a/a.parquet", type: "file", size: DATASET_FILE },
]
  .map((node) => JSON.stringify(node))
  .join("\n");

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bd-coverage-cache-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A reader wired to a temp cache file, with a counting restic stub. */
function reader({
  cachePath,
  manifestPath = null,
  snapshots = [SNAPSHOT],
} = {}) {
  const calls = [];
  let nowMs = 1_000_000;
  const instance = createCoverageReader({
    loadSnapshotList: async () => snapshots,
    ls: async (snapshotId, path, options) => {
      calls.push({ snapshotId, path, options });
      return LS_OUTPUT;
    },
    cachePath,
    manifestPath,
    readManifestText: () => readFileSync(manifestPath, "utf8"),
    ttlMs: 3_600_000,
    timeoutMs: 180_000,
    now: () => nowMs,
  });
  return {
    instance,
    calls,
    advance: (ms) => {
      nowMs += ms;
    },
  };
}

describe("coverage cache persistence", () => {
  it("writes the report to disk, so the next process does not walk at all", async () => {
    const { dir, done } = tempDir();
    const cachePath = join(dir, "coverage.json");
    try {
      const first = reader({ cachePath });
      await first.instance.get();
      expect(first.calls).toHaveLength(1);

      const stored = JSON.parse(readFileSync(cachePath, "utf8"));
      expect(stored.version).toBe(1);
      expect(stored.value.datasets[0].name).toBe("a");
      expect(stored.value.totals.bytes).toBe(DATASET_FILE);

      // A new process (container restart, Watchtower deploy): same file, no walk.
      const second = reader({ cachePath });
      const result = await second.instance.get();
      expect(result.degraded).toBe(false);
      expect(result.value.totals.bytes).toBe(DATASET_FILE);
      expect(second.calls).toHaveLength(0);
    } finally {
      done();
    }
  });

  it("serves the stored report and refreshes behind the request once stale", async () => {
    const { dir, done } = tempDir();
    const cachePath = join(dir, "coverage.json");
    try {
      const first = reader({ cachePath });
      await first.instance.get();

      const second = reader({ cachePath });
      second.advance(3_600_001); // the stored value is now past its TTL
      const stale = await second.instance.get();

      // Answered immediately from disk, not by a walk.
      expect(stale.value.totals.bytes).toBe(DATASET_FILE);
      expect(stale.refreshing).toBe(true);

      await second.instance.settled();
      expect(second.calls).toHaveLength(1);
    } finally {
      done();
    }
  });

  it("ignores a corrupt cache file instead of failing the page", async () => {
    const { dir, done } = tempDir();
    const cachePath = join(dir, "coverage.json");
    try {
      writeFileSync(cachePath, '{"version":1,"asOfMs":');
      const { instance, calls } = reader({ cachePath });
      const result = await instance.get();
      expect(result.degraded).toBe(false);
      expect(result.value.totals.bytes).toBe(DATASET_FILE);
      expect(calls).toHaveLength(1);
    } finally {
      done();
    }
  });

  it("ignores a cache file from an unknown schema version", async () => {
    const { dir, done } = tempDir();
    const cachePath = join(dir, "coverage.json");
    try {
      writeFileSync(
        cachePath,
        JSON.stringify({ version: 99, asOfMs: 1, value: { datasets: [] } }),
      );
      const { instance, calls } = reader({ cachePath });
      const result = await instance.get();
      expect(result.value.totals.bytes).toBe(DATASET_FILE);
      expect(calls).toHaveLength(1);
    } finally {
      done();
    }
  });

  it("still answers when the cache directory cannot be written", async () => {
    const { dir, done } = tempDir();
    try {
      // A directory where the file should be: mkdir/write both fail.
      const cachePath = dir;
      const { instance } = reader({ cachePath });
      const result = await instance.get();
      expect(result.degraded).toBe(false);
      expect(result.value.totals.bytes).toBe(DATASET_FILE);
    } finally {
      done();
    }
  });
});

describe("coverage manifest written by the backup run", () => {
  const manifest = {
    version: 1,
    source: "pipeline",
    root: "/srv",
    datasets_root: "/srv/datasets",
    snapshot: { id: "bbb", short_id: "bbb", time: "2026-11-29T08:45:00Z" },
    datasets: [{ name: "a", path: "/srv/datasets/a", items: 1, bytes: 42 }],
    totals: { items: 1, bytes: 42 },
  };

  it("is preferred over restic: a page view costs no restic call at all", async () => {
    const { dir, done } = tempDir();
    try {
      const manifestPath = join(dir, "latest.json");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const { instance, calls } = reader({ cachePath: null, manifestPath });
      const result = await instance.get();
      expect(calls).toHaveLength(0);
      expect(result.value.source).toBe("pipeline");
      expect(result.value.datasets[0].bytes).toBe(42);
    } finally {
      done();
    }
  });

  it("is ignored when absent, and when it is not a dataset report", async () => {
    const { dir, done } = tempDir();
    try {
      const absent = reader({
        cachePath: null,
        manifestPath: join(dir, "missing.json"),
      });
      expect((await absent.instance.get()).value.totals.bytes).toBe(
        DATASET_FILE,
      );
      expect(absent.calls).toHaveLength(1);

      const wrongShape = join(dir, "wrong.json");
      writeFileSync(wrongShape, JSON.stringify({ version: 1, foo: "bar" }));
      const bad = reader({ cachePath: null, manifestPath: wrongShape });
      expect((await bad.instance.get()).value.totals.bytes).toBe(DATASET_FILE);
      expect(bad.calls).toHaveLength(1);
    } finally {
      done();
    }
  });
});

describe("createPersistedCache", () => {
  it("never rejects, and reports degraded with no value when the loader fails first", async () => {
    const cache = createPersistedCache({
      name: "x",
      loader: async () => {
        throw new Error("nope");
      },
      path: null,
    });
    const result = await cache.get();
    expect(result.degraded).toBe(true);
    expect(result.error).toBe("nope");
    expect(result.value).toBeUndefined();
  });

  it("shares one rebuild between concurrent callers", async () => {
    let runs = 0;
    const cache = createPersistedCache({
      name: "x",
      loader: async () => {
        runs += 1;
        return { n: runs };
      },
      path: null,
    });
    const results = await Promise.all([cache.get(), cache.get(), cache.get()]);
    expect(runs).toBe(1);
    expect(results.map((r) => r.value.n)).toEqual([1, 1, 1]);
  });
});
