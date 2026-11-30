// Snapshot coverage: what is actually inside a snapshot.
//
// The ground truth is the snapshot, not the source tree. Every number here is
// derived from `restic ls --recursive` against one snapshot. That is
// deliberately a different measurement from `contents.js`, which reads the
// staging tree on the host: staging says what the pipeline collected, coverage
// says what restic actually stored. They can disagree without either being
// wrong.
//
// The page renders one thing: the dataset directories under /srv/datasets. So
// the reader walks that subtree only (4.4k nodes, ~3 s over SFTP) instead of all
// of /srv (356k nodes, ~11 s). The report can also arrive precomputed as a
// manifest written by the backup run, and the last good report is persisted, so
// a page view does not pay for the walk at all. See createCoverageReader.
//
// Two things this module must never do:
//   * report an excluded path as merely "missing" — `exclude.txt` names it, so
//     it renders as excluded, with no item count and no byte count;
//   * quietly drop a path that should have been backed up. The cross-check
//     below turns both mismatches into warnings, which is how a future
//     `--one-file-system` would announce itself: /srv/datasets is a separate
//     btrfs filesystem mounted under /srv, so it is in the snapshot only
//     because the job passes no `--one-file-system`.
//
// `tests/coverage.test.js` covers the aggregation, both warning directions and
// the reader's walk; `tests/coverage-cache.test.js` covers the persisted cache,
// the stale-while-revalidate behaviour and the pipeline manifest.

import { readFileSync } from "node:fs";
import { createPersistedCache } from "./persisted-cache.js";
import { config } from "./config.js";
import { listSnapshots, lsSnapshotJson } from "./restic.js";

export const COVERAGE_ROOT = "/srv";

/**
 * Parse restic's exclude-file format: one pattern per line, `#` comments,
 * blank lines ignored. Braces are expanded because the file documents groups
 * as `/srv/.um790-backup/{state,cache,ssh,staging/.tmp}`, and a literal brace
 * path would exclude nothing.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseExcludeFile(text) {
  if (typeof text !== "string") return [];
  const patterns = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    for (const part of expandBraces(line)) {
      const pattern = part.trim();
      if (pattern) patterns.push(pattern);
    }
  }
  return patterns;
}

function expandBraces(line) {
  const match = line.match(/^(.*)\{([^{}]+)\}(.*)$/);
  if (!match) return [line];
  return match[2]
    .split(",")
    .flatMap((alt) => expandBraces(`${match[1]}${alt.trim()}${match[3]}`));
}

/**
 * Compile one glob segment to an anchored regexp. Only `*`, `**` and `?` are
 * special; everything else is escaped, so a path containing `.` is literal.
 */
function globRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${out}$`);
}

function ancestors(path) {
  const parts = path.split("/").filter(Boolean);
  return parts.map((_, index) => `/${parts.slice(0, index + 1).join("/")}`);
}

function compileRule(raw) {
  const pattern = raw.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!pattern) return null;
  // A bare name (`node_modules`) matches a path segment anywhere, which is how
  // restic treats a pattern without a slash. A pattern with a slash is anchored.
  if (!pattern.includes("/")) {
    const re = globRegExp(pattern);
    return (path) =>
      path
        .split("/")
        .filter(Boolean)
        .some((segment) => re.test(segment));
  }
  const absolute = pattern.startsWith("/") ? pattern : `/${pattern}`;

  const re = globRegExp(absolute);
  return (path) => ancestors(path).some((ancestor) => re.test(ancestor));
}

/**
 * @param {string[]} patterns
 * @returns {(path: string) => boolean}
 */
export function createExcludeMatcher(patterns) {
  const rules = patterns.map(compileRule).filter(Boolean);
  return (path) => rules.some((rule) => rule(path));
}

/**
 * restic emits newline-delimited JSON: a header line (no `path`/`type`) then
 * one node per entry. Skip anything without both fields rather than trusting
 * every line to be a node.
 *
 * @param {string} stdout
 * @returns {{path: string, type: string, size: number}[]}
 */
export function parseLsJson(stdout) {
  const nodes = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // a truncated or non-JSON line must not fail the whole listing
    }
    if (!entry || typeof entry.path !== "string") continue;
    if (typeof entry.type !== "string") continue;
    nodes.push({
      path: entry.path,
      type: entry.type,
      size: Number.isFinite(entry.size) ? entry.size : 0,
    });
  }
  return nodes;
}

/** Directories are not items; only regular files carry a size worth summing. */
function isFile(node) {
  return node.type === "file";
}

/**
 * Aggregate one path and everything beneath it. `present` means the snapshot
 * contains a node at that path at all — an empty directory counts, because it
 * is evidence the path was not skipped.
 *
 * @param {{path: string, type: string, size: number}[]} nodes
 * @param {string} prefix
 */
export function summarise(nodes, prefix) {
  const base = prefix.replace(/\/+$/, "");
  let present = false;
  let items = 0;
  let bytes = 0;
  for (const node of nodes) {
    if (node.path !== base && !node.path.startsWith(`${base}/`)) continue;
    present = true;
    if (isFile(node)) {
      items += 1;
      bytes += node.size;
    }
  }
  return { present, items, bytes };
}

/** Aggregate each immediate child of `prefix`, for the row's breakdown. */
export function directChildren(nodes, prefix) {
  const base = prefix.replace(/\/+$/, "");
  const prefixWithSlash = `${base}/`;
  const children = new Map();
  for (const node of nodes) {
    if (!node.path.startsWith(prefixWithSlash)) continue;
    const name = node.path.slice(prefixWithSlash.length).split("/")[0];
    if (!name) continue;
    const path = `${base}/${name}`;
    if (!children.has(path)) {
      children.set(path, { path, present: true, items: 0, bytes: 0 });
    }
    if (isFile(node)) {
      const child = children.get(path);
      child.items += 1;
      child.bytes += node.size;
    }
  }
  return [...children.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The dataset directories actually present in the snapshot: the immediate
 * child directories of `<root>/datasets`, with their aggregated byte totals.
 * Files directly under datasets/ are not datasets, so they are skipped.
 *
 * @param {{path: string, type: string, size: number}[]} nodes
 * @param {string} [datasetsRoot]
 * @returns {{name: string, path: string, items: number, bytes: number}[]}
 */
export function listDatasets(
  nodes,
  datasetsRoot = `${COVERAGE_ROOT}/datasets`,
) {
  const base = datasetsRoot.replace(/\/+$/, "");
  const prefix = `${base}/`;
  const names = new Set();
  for (const node of nodes) {
    if (node.type !== "dir" || !node.path.startsWith(prefix)) continue;
    const name = node.path.slice(prefix.length);
    if (!name || name.includes("/")) continue;
    names.add(name);
  }
  return [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const path = `${base}/${name}`;
      const summary = summarise(nodes, path);
      return { name, path, items: summary.items, bytes: summary.bytes };
    });
}

function isUnder(path, root) {
  return path === root || path.startsWith(`${root}/`);
}

function pathOf(root) {
  return typeof root === "string" ? root : root.path;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build the coverage report from already-fetched listings. Pure, so the warning
 * matrix is testable without restic or a snapshot.
 *
 * @param {object} input
 * @param {{id?: string, short_id?: string, time?: string}|null} input.snapshot
 * @param {{path: string, type?: string}[]|string[]} input.roots  top-level entries found in the snapshot
 * @param {{path: string, type: string, size: number}[]} input.nodes  the recursive listings
 * @param {string[]} [input.baselineRoots]  top-level entries of the previous snapshot
 * @param {string|null} input.excludeText  contents of exclude.txt, null when unreadable
 * @param {string} [input.excludePath]
 * @param {{path: string, error: string}[]} [input.errors]  roots whose listing failed
 * @param {string} [input.root]
 */
export function buildCoverage({
  snapshot = null,
  roots = [],
  nodes = [],
  baselineRoots = [],
  excludeText = null,
  excludePath = null,
  errors = [],
  root = COVERAGE_ROOT,
}) {
  const rootPath = root.replace(/\/+$/, "");
  const patterns = parseExcludeFile(excludeText ?? "");
  const isExcluded = createExcludeMatcher(patterns);
  const warnings = [];
  const warn = (kind, path, detail) => {
    warnings.push({ kind, path, detail: detail ?? null });
  };

  if (excludeText === null || excludeText === undefined) {
    warn("exclude-unreadable", excludePath);
  }

  // The universe: what this snapshot lists, plus what the previous snapshot
  // listed. The baseline is what makes a vanished path (the --one-file-system
  // signature) visible on the *next* run — a path that is simply gone from
  // discovery cannot announce its own absence.
  const top = new Map();
  for (const entry of roots) {
    const path = pathOf(entry);
    if (isUnder(path, rootPath) && path !== rootPath) top.set(path, path);
  }
  for (const path of baselineRoots) {
    if (isUnder(path, rootPath) && path !== rootPath && !top.has(path)) {
      top.set(path, path);
    }
  }

  const rows = [];
  const seen = new Set();
  let totalItems = 0;
  let totalBytes = 0;

  for (const path of [...top.values()].sort((a, b) => a.localeCompare(b))) {
    seen.add(path);
    const excluded = isExcluded(path);
    const failure = errors.find((entry) => entry.path === path);

    if (failure) {
      rows.push({
        path,
        status: "error",
        excluded,
        present: false,
        items: null,
        bytes: null,
        children: [],
        error: failure.error,
      });
      warn("unreadable", path, failure.error);
      continue;
    }

    const summary = summarise(nodes, path);
    let status;
    if (excluded) status = summary.present ? "excluded-present" : "excluded";
    else status = summary.present ? "included" : "absent";

    rows.push({
      path,
      status,
      excluded,
      present: summary.present,
      // An excluded or absent path has no item count and no byte count. Zero
      // would read as "we looked and found nothing", which is a different claim.
      items: summary.present ? summary.items : null,
      bytes: summary.present ? summary.bytes : null,
      children: summary.present ? directChildren(nodes, path) : [],
      error: null,
    });

    if (summary.present) {
      totalItems += summary.items;
      totalBytes += summary.bytes;
    }

    if (excluded && summary.present) {
      warn("excluded-but-present", path);
    } else if (!excluded && !summary.present) {
      warn("absent-unexplained", path);
    }
  }

  // Every concrete entry in exclude.txt becomes a row, present or not. That is
  // what makes an exclusion visible as a decision instead of an absence. Globs
  // are skipped as rows: there is no single path to name.
  for (const pattern of patterns) {
    const path = pattern.replace(/\/+$/, "");
    if (path.includes("*") || path.includes("?")) continue;
    if (!isUnder(path, rootPath) || path === rootPath) continue;
    if (seen.has(path)) continue;
    seen.add(path);

    const summary = summarise(nodes, path);
    rows.push({
      path,
      status: summary.present ? "excluded-present" : "excluded",
      excluded: true,
      present: summary.present,
      items: summary.present ? summary.items : null,
      bytes: summary.present ? summary.bytes : null,
      children: [],
      error: null,
    });
    if (summary.present) warn("excluded-but-present", path);
  }

  rows.sort((a, b) => a.path.localeCompare(b.path));

  return {
    root: rootPath,
    datasets: listDatasets(nodes, `${rootPath}/datasets`),
    snapshot: snapshot
      ? {
          id: snapshot.id ?? null,
          short_id: snapshot.short_id ?? null,
          time: snapshot.time ?? null,
        }
      : null,
    exclude: { path: excludePath, ok: excludeText != null, patterns },
    rows,
    warnings,
    totals: { items: totalItems, bytes: totalBytes },
  };
}

/**
 * The report the /coverage view renders: the immediate child directories of
 * `<root>/datasets`, each with its aggregated size, and the snapshot it was
 * measured in.
 *
 * Deliberately narrow. `buildCoverage` above builds the full row/warning matrix
 * and needs a recursive walk of every top-level path under /srv; the page needs
 * none of that, and paying for it was what made a cold /coverage take 17.7 s.
 * `buildCoverage` is kept for its row/warning semantics (and its tests), but it
 * is no longer on the page's hot path.
 *
 * @param {object} [input]
 * @param {{id?: string, short_id?: string, time?: string}|null} [input.snapshot]
 * @param {{path: string, type: string, size: number}[]} [input.nodes]
 * @param {string} [input.root]
 * @param {"restic"|"pipeline"} [input.source]  where the numbers came from
 */
export function buildDatasetReport({
  snapshot = null,
  nodes = [],
  root = COVERAGE_ROOT,
  source = "restic",
} = {}) {
  const rootPath = root.replace(/\/+$/, "");
  const datasetsRoot = `${rootPath}/datasets`;
  const datasets = listDatasets(nodes, datasetsRoot);
  return {
    version: 1,
    source,
    root: rootPath,
    datasets_root: datasetsRoot,
    snapshot: snapshot
      ? {
          id: snapshot.id ?? null,
          short_id: snapshot.short_id ?? null,
          time: snapshot.time ?? null,
        }
      : null,
    datasets,
    totals: datasets.reduce(
      (totals, dataset) => ({
        items: totals.items + dataset.items,
        bytes: totals.bytes + dataset.bytes,
      }),
      { items: 0, bytes: 0 },
    ),
  };
}

/** A snapshot with no /srv/datasets is empty coverage, not a broken read. */
function isMissingPath(error) {
  return /not found|does not exist|no such file/i.test(errorText(error));
}

/**
 * Reader for the coverage view.
 *
 * Three sources, cheapest first:
 *
 *   1. A manifest written by the backup run (`/backup/coverage/latest.json`,
 *      read-only mount). The pipeline already had the tree in hand, so this is
 *      a file read — no restic call at all.
 *   2. The last good report persisted by this process under /data. Served
 *      immediately, even across a container restart; rebuilt behind the request
 *      when it is older than the TTL.
 *   3. `restic ls --recursive` of /srv/datasets only, with the longer timeout
 *      and the oversized output buffer that walk needs.
 *
 * `createPersistedCache` supplies the TTL, single-flight, write-through and
 * stale-while-error behaviour; a page must not 500 because restic or the NAS is
 * down.
 *
 * @param {object} [deps]
 */
export function createCoverageReader({
  loadSnapshotList = listSnapshots,
  ls = lsSnapshotJson,
  manifestPath = config().coverageManifestPath,
  cachePath = config().coverageCachePath,
  readManifestText = () => readFileSync(manifestPath, "utf8"),
  ttlMs = config().coverageTtlMs,
  timeoutMs = config().coverageTimeoutMs,
  maxBuffer = config().coverageLsMaxBufferBytes,
  root = COVERAGE_ROOT,
  now = () => Date.now(),
  readText = readFileSync,
  writeText = undefined,
} = {}) {
  const rootPath = root.replace(/\/+$/, "");
  const datasetsPath = `${rootPath}/datasets`;

  /** The pipeline's own measurement, when the backup run wrote one. */
  function readManifest() {
    if (!manifestPath) return null;
    try {
      const stored = JSON.parse(readManifestText());
      if (!stored || !Array.isArray(stored.datasets)) return null;
      return { ...stored, source: "pipeline" };
    } catch {
      return null; // absent or half-written: fall through to restic
    }
  }

  async function load() {
    const manifest = readManifest();
    if (manifest) return manifest;

    const snapshots = await loadSnapshotList();
    const ordered = (snapshots ?? [])
      .filter((snap) => snap && snap.id && snap.time)
      .sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const latest = ordered.at(-1);
    if (!latest) throw new Error("no snapshots to measure");

    const nodes = [];
    try {
      // Positional path + --recursive. Deliberately one call: the dataset
      // subtree is small, and walking the rest of /srv is what the page does
      // not need. Not `push(...parseLsJson(...))`: spreading a large node list
      // overflows the call stack.
      for (const node of parseLsJson(
        await ls(latest.id, datasetsPath, {
          recursive: true,
          timeoutMs,
          maxBuffer,
        }),
      )) {
        nodes.push(node);
      }
    } catch (error) {
      // A snapshot that predates /srv/datasets is empty coverage. Anything else
      // (NAS down, repo locked, timeout) must keep the last good report, so it
      // is re-thrown for the cache to flag degraded.
      if (!isMissingPath(error)) throw error;
    }

    return buildDatasetReport({
      snapshot: latest,
      nodes,
      root: rootPath,
      source: "restic",
    });
  }

  return createPersistedCache({
    name: "coverage",
    ttlMs,
    loader: load,
    path: cachePath,
    now,
    readText,
    writeText,
  });
}
