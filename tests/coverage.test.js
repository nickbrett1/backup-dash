import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCoverage,
  createCoverageReader,
  createExcludeMatcher,
  directChildren,
  listDatasets,
  parseExcludeFile,
  parseLsJson,
  summarise,
} from "../src/lib/coverage.js";
import { formatBytes } from "../src/lib/status.js";
import { config } from "../src/lib/config.js";

const EXCLUDE = `# paths the backup job leaves out of restic
/srv/datasets-cache
/srv/.um790-backup/{state,cache,ssh,staging/.tmp}
`;

// 13,653,072,493 bytes for databento/data alone, verified against snapshot
// 280eb03c. The rest of /srv/datasets takes the aggregate to 16,000,000,000
// bytes, which formatBytes renders as "14.9 GB" — the number the view must show.
const DATABENTO = 13_653_072_493;
const DATASETS_TOTAL = 16_000_000_000;

function line(path, type = "file", size = 0) {
  return JSON.stringify({ path, type, size });
}

function ls(...nodes) {
  return `${nodes.join("\n")}\n`;
}

/** A healthy snapshot: datasets present, its cache and the backup internals excluded. */
function healthyNodes() {
  return [
    { path: "/srv/datasets", type: "dir", size: 0 },
    { path: "/srv/datasets/databento", type: "dir", size: 0 },
    { path: "/srv/datasets/databento/data", type: "dir", size: 0 },
    {
      path: "/srv/datasets/databento/data/ohlcv.parquet",
      type: "file",
      size: DATABENTO,
    },
    {
      path: "/srv/datasets/other.bin",
      type: "file",
      size: DATASETS_TOTAL - DATABENTO,
    },
    { path: "/srv/.um790-backup", type: "dir", size: 0 },
    { path: "/srv/.um790-backup/secrets", type: "dir", size: 0 },
    {
      path: "/srv/.um790-backup/secrets/dashboard.env",
      type: "file",
      size: 120,
    },
    { path: "/srv/.um790-backup/staging", type: "dir", size: 0 },
    { path: "/srv/.um790-backup/staging/pg", type: "dir", size: 0 },
    {
      path: "/srv/.um790-backup/staging/pg/app.dump",
      type: "file",
      size: 2048,
    },
  ];
}

function healthyCoverage(overrides = {}) {
  return buildCoverage({
    snapshot: {
      id: "280eb03c00000000000000000000000000000000000000000000000000000000",
      short_id: "280eb03c",
      time: "2026-11-29T08:45:00.000Z",
    },
    roots: ["/srv/.um790-backup", "/srv/datasets"],
    nodes: healthyNodes(),
    baselineRoots: ["/srv/.um790-backup", "/srv/datasets"],
    excludeText: EXCLUDE,
    excludePath: "/backup/exclude.txt",
    ...overrides,
  });
}

describe("exclude.txt parsing", () => {
  it("skips comments and blanks, and expands braces into separate paths", () => {
    expect(parseExcludeFile(EXCLUDE)).toEqual([
      "/srv/datasets-cache",
      "/srv/.um790-backup/state",
      "/srv/.um790-backup/cache",
      "/srv/.um790-backup/ssh",
      "/srv/.um790-backup/staging/.tmp",
    ]);
    expect(parseExcludeFile("")).toEqual([]);
    expect(parseExcludeFile(undefined)).toEqual([]);
  });

  it("matches a path, its descendants, a glob, and a bare name", () => {
    const match = createExcludeMatcher([
      "/srv/datasets-cache",
      "/srv/.um790-backup/staging/.tmp",
      "/srv/**/cache.db",
      "node_modules",
    ]);
    expect(match("/srv/datasets-cache")).toBe(true);
    expect(match("/srv/datasets-cache/nested/file")).toBe(true);
    expect(match("/srv/datasets-cache-other")).toBe(false);
    expect(match("/srv/.um790-backup/staging/.tmp/x")).toBe(true);
    expect(match("/srv/app/node_modules/pkg")).toBe(true);
    expect(match("/srv/app/index.js")).toBe(false);
  });
});

describe("restic ls --json parsing", () => {
  it("skips the header line and keeps nodes with a path and type", () => {
    const stdout = ls(
      JSON.stringify({ time: "2026-11-29T08:45:00Z", paths: ["/srv"] }),
      line("/srv/datasets", "dir"),
      line("/srv/datasets/a.parquet", "file", 10),
      "not json",
    );
    expect(parseLsJson(stdout)).toEqual([
      { path: "/srv/datasets", type: "dir", size: 0 },
      { path: "/srv/datasets/a.parquet", type: "file", size: 10 },
    ]);
    expect(parseLsJson("")).toEqual([]);
  });
});

describe("aggregation", () => {
  it("sums files under a prefix and counts only files as items", () => {
    expect(summarise(healthyNodes(), "/srv/datasets")).toEqual({
      present: true,
      items: 2,
      bytes: DATASETS_TOTAL,
    });
    expect(formatBytes(DATASETS_TOTAL)).toBe("14.9 GB");
  });

  it("reports a path with no nodes as absent, not as empty", () => {
    expect(summarise(healthyNodes(), "/srv/datasets-cache")).toEqual({
      present: false,
      items: 0,
      bytes: 0,
    });
  });

  it("lists dataset directories present in the snapshot, skipping plain files", () => {
    const datasets = listDatasets(healthyNodes());
    expect(datasets.map((item) => item.name)).toEqual(["databento"]);
    expect(datasets[0]).toMatchObject({
      path: "/srv/datasets/databento",
      bytes: DATABENTO,
    });
  });

  it("breaks a top-level row into immediate children", () => {
    const children = directChildren(healthyNodes(), "/srv/.um790-backup");
    expect(children.map((child) => child.path)).toEqual([
      "/srv/.um790-backup/secrets",
      "/srv/.um790-backup/staging",
    ]);
    expect(children[0]).toMatchObject({ items: 1, bytes: 120 });
  });
});

describe("coverage report", () => {
  it("shows /srv/datasets as included with its byte total", () => {
    const coverage = healthyCoverage();
    const datasets = coverage.rows.find((row) => row.path === "/srv/datasets");
    expect(datasets).toMatchObject({
      status: "included",
      present: true,
      excluded: false,
      items: 2,
      bytes: DATASETS_TOTAL,
    });
    expect(formatBytes(datasets.bytes)).toBe("14.9 GB");
    expect(coverage.totals.bytes).toBe(DATASETS_TOTAL + 120 + 2048);
  });

  it("shows an excluded path as excluded, not as missing, and never as zero", () => {
    const coverage = healthyCoverage();
    const cache = coverage.rows.find(
      (row) => row.path === "/srv/datasets-cache",
    );
    expect(cache).toMatchObject({
      status: "excluded",
      present: false,
      excluded: true,
      items: null,
      bytes: null,
    });
    // The backup internals are excluded too, and are rows in their own right —
    // that is what keeps them from reading as gaps.
    const state = coverage.rows.find(
      (row) => row.path === "/srv/.um790-backup/state",
    );
    expect(state.status).toBe("excluded");
    expect(state.bytes).toBeNull();
    // secrets/ is NOT excluded and is in the snapshot: it appears in the
    // breakdown of .um790-backup, not as an excluded row.
    const backup = coverage.rows.find(
      (row) => row.path === "/srv/.um790-backup",
    );
    expect(backup.status).toBe("included");
    expect(backup.children.map((child) => child.path)).toContain(
      "/srv/.um790-backup/secrets",
    );
    expect(
      coverage.rows.find((row) => row.path === "/srv/.um790-backup/secrets"),
    ).toBeUndefined();
  });

  it("has no warnings when exclude.txt and the snapshot agree", () => {
    expect(healthyCoverage().warnings).toEqual([]);
  });

  it("warns when an excluded path appears in the snapshot", () => {
    // The inverse of the --one-file-system case: the exclusion silently stopped
    // working. A present-but-excluded path is the signal.
    const coverage = healthyCoverage({
      nodes: [
        ...healthyNodes(),
        { path: "/srv/datasets-cache", type: "dir", size: 0 },
        { path: "/srv/datasets-cache/blob", type: "file", size: 10 },
      ],
    });
    expect(
      coverage.warnings.find(
        (warning) =>
          warning.kind === "excluded-but-present" &&
          warning.path === "/srv/datasets-cache",
      ),
    ).toBeTruthy();
  });

  it("warns when a path the exclude list does not mention is absent", () => {
    // This is the --one-file-system regression: /srv/datasets is a separate
    // btrfs filesystem, so a future flag would drop it from `ls` while
    // exclude.txt stays silent. The baseline (previous snapshot) is what makes
    // the vanished path nameable.
    const coverage = healthyCoverage({
      roots: ["/srv/.um790-backup"],
      nodes: healthyNodes().filter(
        (node) =>
          node.path !== "/srv/datasets" &&
          !node.path.startsWith("/srv/datasets/"),
      ),
      baselineRoots: ["/srv/.um790-backup", "/srv/datasets"],
    });
    const warning = coverage.warnings.find(
      (item) =>
        item.kind === "absent-unexplained" && item.path === "/srv/datasets",
    );
    expect(warning).toBeTruthy();
    const row = coverage.rows.find((item) => item.path === "/srv/datasets");
    expect(row.status).toBe("absent");
    expect(row.bytes).toBeNull();
  });

  it("does not warn about an excluded path that is absent", () => {
    const coverage = healthyCoverage();
    expect(
      coverage.warnings.some(
        (warning) => warning.path === "/srv/datasets-cache",
      ),
    ).toBe(false);
  });

  it("warns once when exclude.txt cannot be read, and does not treat that as absence", () => {
    const coverage = healthyCoverage({ excludeText: null });
    expect(coverage.exclude.ok).toBe(false);
    expect(coverage.warnings).toEqual([
      { kind: "exclude-unreadable", path: "/backup/exclude.txt", detail: null },
    ]);
  });

  it("degrades one row when a subtree cannot be listed, instead of dropping it", () => {
    const coverage = healthyCoverage({
      errors: [{ path: "/srv/.um790-backup", error: "restic failed (1)" }],
    });
    const row = coverage.rows.find(
      (item) => item.path === "/srv/.um790-backup",
    );
    expect(row.status).toBe("error");
    expect(row.error).toMatch(/restic failed/);
    expect(coverage.warnings).toContainEqual({
      kind: "unreadable",
      path: "/srv/.um790-backup",
      detail: "restic failed (1)",
    });
    // The other top-level row still renders.
    expect(
      coverage.rows.find((item) => item.path === "/srv/datasets").status,
    ).toBe("included");
  });
});

describe("coverage reader", () => {
  const snapshots = [
    { id: "bbb", short_id: "bbb", time: "2026-11-29T08:45:00Z" },
    { id: "aaa", short_id: "aaa", time: "2026-11-28T08:45:00Z" },
  ];

  function fakeLs(calls) {
    return async (snapshotId, path, options = {}) => {
      calls.push({ snapshotId, path, options });
      if (path === "/srv") {
        return ls(
          line("/srv", "dir"),
          line("/srv/datasets", "dir"),
          line("/srv/.um790-backup", "dir"),
        );
      }
      if (path === "/srv/datasets") {
        // Directories, because that is what a dataset is: a plain file sitting
        // in datasets/ is not one, and listDatasets skips it on purpose.
        return ls(
          line("/srv/datasets", "dir"),
          line("/srv/datasets/a", "dir"),
          line("/srv/datasets/a/a.parquet", "file", DATASET_FILE),
          line("/srv/datasets/b", "dir"),
          line("/srv/datasets/b/b.parquet", "file", DATASET_FILE),
        );
      }
      if (path === "/srv/.um790-backup") {
        return ls(
          line("/srv/.um790-backup", "dir"),
          line("/srv/.um790-backup/secrets", "dir"),
          line("/srv/.um790-backup/secrets/dashboard.env", "file", 120),
        );
      }
      throw new Error(`unexpected path ${path}`);
    };
  }

  const DATASET_FILE = 8_000_000_000;

  function reader(overrides = {}) {
    const calls = [];
    let nowMs = 1_000_000;
    const instance = createCoverageReader({
      loadSnapshotList: async () => snapshots,
      ls: fakeLs(calls),
      readExclude: () => EXCLUDE,
      excludePath: "/backup/exclude.txt",
      ttlMs: 3_600_000,
      timeoutMs: 180_000,
      now: () => nowMs,
      // Never the real /data or /backup paths: a test must not depend on, or
      // write to, the host's volumes.
      cachePath: null,
      readManifestText: () => "",
      ...overrides,
    });
    return {
      instance,
      calls,
      advance: (ms) => {
        nowMs += ms;
      },
    };
  }

  it("walks only the dataset subtree, with the longer timeout and buffer", async () => {
    const { instance, calls } = reader();
    const result = await instance.get();
    expect(result.degraded).toBe(false);

    // One walk, of the one subtree the page renders. The /srv discovery call is
    // gone: the other top-level paths hold ~350k of the snapshot's 356k nodes
    // and the page shows none of them.
    expect(calls.map((call) => call.path)).toEqual(["/srv/datasets"]);
    expect(calls[0].options.recursive).toBe(true);
    expect(calls[0].options.timeoutMs).toBe(180_000);
    // The subtree exceeds Node's default child-process buffer.
    expect(calls[0].options.maxBuffer).toBeGreaterThan(16 * 1024 * 1024);

    expect(result.value.source).toBe("restic");
    expect(result.value.snapshot.id).toBe("bbb"); // newest by time
    expect(result.value.totals.bytes).toBe(DATASET_FILE * 2);
  });

  it("caches for an hour, then serves the old report while it rebuilds", async () => {
    const { instance, calls, advance } = reader();
    await instance.get();
    const afterFirst = calls.length;

    advance(59_000); // beyond the 60 s default: still a hit here
    await instance.get();
    expect(calls.length).toBe(afterFirst);

    advance(3_600_000); // past the hour: answer now, rebuild behind the request
    const stale = await instance.get();
    expect(stale.refreshing).toBe(true);
    expect(stale.value.totals.bytes).toBe(DATASET_FILE * 2);

    await instance.settled();
    expect(calls.length).toBeGreaterThan(afterFirst);
  });

  it("is single-flight: concurrent readers share one walk", async () => {
    const { instance, calls } = reader();
    const results = await Promise.all([
      instance.get(),
      instance.get(),
      instance.get(),
    ]);
    expect(results.map((result) => result.value.totals.bytes)).toEqual([
      DATASET_FILE * 2,
      DATASET_FILE * 2,
      DATASET_FILE * 2,
    ]);
    // One walk, not three.
    expect(calls).toHaveLength(1);
  });

  it("keeps the last good report and flags it degraded when a refresh fails", async () => {
    let fail = false;
    const { instance, advance } = reader({
      loadSnapshotList: async () => {
        if (fail) throw new Error("restic failed (1)");
        return snapshots;
      },
    });
    const first = await instance.get();
    expect(first.degraded).toBe(false);

    fail = true;
    advance(3_600_001);
    // The request is still answered at once, from the last good report.
    const stale = await instance.get();
    expect(stale.value).toEqual(first.value);
    await instance.settled();

    // The failure is then reported rather than hidden.
    const after = await instance.get();
    expect(after.degraded).toBe(true);
    expect(after.error).toMatch(/restic failed/);
    expect(after.value).toEqual(first.value);
    expect(after.asOf).toBe(first.asOf);
  });

  it("resolves rather than rejecting when restic has never answered", async () => {
    const instance = createCoverageReader({
      loadSnapshotList: async () => {
        throw new Error("no repo");
      },
      ls: async () => "",
      readExclude: () => EXCLUDE,
    });
    const result = await instance.get();
    expect(result.degraded).toBe(true);
    expect(result.value).toBeUndefined();
  });
});

describe("coverage config defaults", () => {
  it("defaults to an hourly cache and a three-minute per-directory timeout", () => {
    const saved = { ...process.env };
    delete process.env.COVERAGE_TTL_MS;
    delete process.env.COVERAGE_TIMEOUT_MS;
    try {
      expect(config().coverageTtlMs).toBe(3_600_000);
      expect(config().coverageTimeoutMs).toBe(180_000);
    } finally {
      process.env = saved;
    }
  });

  it("gives coverage ls calls more than Node's 16 MiB default buffer", () => {
    const saved = { ...process.env };
    delete process.env.COVERAGE_LS_MAX_BUFFER_BYTES;
    try {
      expect(config().coverageLsMaxBufferBytes).toBeGreaterThan(
        16 * 1024 * 1024,
      );
    } finally {
      process.env = saved;
    }
  });
});

describe("coverage with a directory larger than the default buffer", () => {
  it("enumerates it instead of failing with a maxBuffer error", async () => {
    // Regression: the largest top-level tree (all container data) produced more
    // `restic ls` output than Node's 16 MiB child-process cap, and the row
    // rendered status "error" with ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
    const dir = mkdtempSync(join(tmpdir(), "bd-coverage-big-"));
    const savedPath = process.env.PATH;
    const NODES = 400_000; // ~28 MB of JSON lines, comfortably over 16 MiB
    const stub = join(dir, "restic");
    writeFileSync(
      stub,
      `#!${process.execPath}
const args = process.argv.slice(2);
const out = (value) => process.stdout.write(value);
if (args.includes("snapshots")) {
  out(JSON.stringify([{ id: "snap1", short_id: "snap1", time: "2026-11-29T08:45:00Z" }]));
} else {
  const lines = [JSON.stringify({ path: "/srv/datasets/big", type: "dir" })];
  for (let i = 0; i < ${NODES}; i += 1) {
    lines.push(
      JSON.stringify({
        path: "/srv/datasets/big/file-" + i,
        type: "file",
        size: 1,
      }),
    );
  }
  out(lines.join("\\n") + "\\n");
}
`,
    );
    chmodSync(stub, 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    try {
      const reader = createCoverageReader({
        cachePath: null,
        readManifestText: () => "",
      });
      const result = await reader.get();
      expect(result.degraded).toBe(false);
      expect(result.value.datasets).toEqual([
        { name: "big", path: "/srv/datasets/big", items: NODES, bytes: NODES },
      ]);
      expect(result.value.totals).toEqual({ items: NODES, bytes: NODES });
    } finally {
      process.env.PATH = savedPath;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
