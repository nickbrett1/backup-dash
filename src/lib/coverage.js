// Snapshot coverage: what is actually inside a snapshot.
//
// The ground truth is the snapshot, not the source tree. Every number here is
// derived from `restic ls --recursive` against one snapshot, aggregated per
// top-level path under /srv. That is deliberately a different measurement from
// `contents.js`, which reads the staging tree on the host: staging says what the
// pipeline collected, coverage says what restic actually stored. They can
// disagree without either being wrong.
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
// the cache's TTL/single-flight/stale-while-error behaviour.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCache } from "./cache.js";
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
 * Reader for the coverage view.
 *
 * `restic ls --recursive` over the whole of /srv is too expensive for the
 * default 20 s subprocess timeout, and the global mutex means the calls run one
 * at a time. So this walks it one top-level directory at a time, each with its
 * own longer timeout, and caches the result hourly instead of for the default
 * minute. `createCache` supplies the single-flight and stale-while-error
 * behaviour: a page must not 500 because restic or the NAS is down.
 *
 * @param {object} [deps]
 */
export function createCoverageReader({
  loadSnapshotList = listSnapshots,
  ls = lsSnapshotJson,
  excludePath = join(config().backupDir, "exclude.txt"),
  readExclude = () => readFileSync(excludePath, "utf8"),
  ttlMs = config().coverageTtlMs,
  timeoutMs = config().coverageTimeoutMs,
  maxBuffer = config().coverageLsMaxBufferBytes,
  root = COVERAGE_ROOT,
  now = () => Date.now(),
} = {}) {
  const rootPath = root.replace(/\/+$/, "");

  function readExcludeText() {
    try {
      return readExclude();
    } catch {
      return null; // unreadable is a warning, not a failure of the view
    }
  }

  async function topLevel(snapshotId) {
    const nodes = parseLsJson(
      // No --recursive: restic lists this directory and its direct children,
      // which is the cheap discovery call. A recursive walk of /srv is exactly
      // what this design exists to avoid.
      await ls(snapshotId, rootPath, {
        recursive: false,
        timeoutMs,
        maxBuffer,
      }),
    );
    return nodes
      .filter((node) => node.path !== rootPath)
      .filter((node) => isUnder(node.path, rootPath))
      .filter((node) => !node.path.slice(rootPath.length + 1).includes("/"))
      .map((node) => node.path);
  }

  async function load() {
    const snapshots = await loadSnapshotList();
    const ordered = (snapshots ?? [])
      .filter((snap) => snap && snap.id && snap.time)
      .sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const latest = ordered.at(-1);
    if (!latest) throw new Error("no snapshots to measure");
    const previous = ordered.at(-2) ?? null;

    const roots = await topLevel(latest.id);

    // Best effort: a missing baseline only costs one warning direction.
    let baselineRoots = [];
    if (previous) {
      try {
        baselineRoots = await topLevel(previous.id);
      } catch {
        baselineRoots = [];
      }
    }

    const nodes = [];
    const errors = [];
    for (const path of roots) {
      try {
        // Not `nodes.push(...parseLsJson(...))`: spreading a six-figure node
        // list overflows the call stack ("Maximum call stack size exceeded").
        for (const node of parseLsJson(
          await ls(latest.id, path, {
            recursive: true,
            timeoutMs,
            maxBuffer,
          }),
        )) {
          nodes.push(node);
        }
      } catch (error) {
        // One unreadable subtree degrades its row; the rest of the report is
        // still worth rendering.
        errors.push({ path, error: errorText(error) });
      }
    }

    return buildCoverage({
      snapshot: latest,
      roots,
      nodes,
      baselineRoots,
      excludeText: readExcludeText(),
      excludePath,
      errors,
      root: rootPath,
    });
  }

  return createCache({ name: "coverage", ttlMs, loader: load, now });
}
