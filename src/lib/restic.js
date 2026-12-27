// The single place restic is invoked.
//
// Three invariants live here and nowhere else:
//   1. every argv carries `--no-lock` — the dashboard must be invisible to
//      restic's lock protocol, or it can delay/block the 03:30 run;
//   2. the verb comes from a closed enum of read verbs (never a string from a
//      caller, never user input);
//   3. at most one restic process runs at a time.
//
// `tests/restic-argv.test.js` exercises all three.

import { execFile } from "node:child_process";
import { config } from "./config.js";

/** Closed verb allowlist. Nothing outside this object can be passed. */
export const ResticVerb = Object.freeze({
  SNAPSHOTS: "snapshots",
  STATS: "stats",
  VERSION: "version",
  CAT: "cat",
  // `ls` is read-only: it walks a snapshot's tree and prints it. It is listed
  // here explicitly so coverage can measure the snapshot itself; it stays out
  // of MUTATING_VERBS below for the same reason.
  LS: "ls",
});

const ALLOWED = new Set(Object.values(ResticVerb));

/** Named so the test can assert on intent, not just the enum. */
export const MUTATING_VERBS = Object.freeze([
  "backup",
  "forget",
  "prune",
  "check",
  "unlock",
  "restore",
  "tag",
  "copy",
  "mount",
  "dump",
  "key",
  "migrate",
  "init",
  "rewrite",
]);

function assertVerb(verb) {
  if (!ALLOWED.has(verb)) {
    throw new Error(`restic verb "${verb}" is not in the read-only allowlist`);
  }
}

/**
 * restic's sftp backend builds `ssh <sftp.args> -s sftp user@host` itself, so the
 * options go in `sftp.args` and restic supplies the host and subsystem. Using
 * `sftp.command` instead requires spelling the whole ssh line out and gets the
 * subsystem/host ordering wrong (verified against restic 0.18.1: `ssh ... -s sftp`
 * with no host fails with "You must specify a subsystem to invoke").
 *
 * This is the same shape the 03:30 pipeline uses, so the two agree on port, key
 * and host-key policy.
 */
function sftpArgs(cfg) {
  return [
    `-p ${cfg.resticPort}`,
    `-i ${cfg.resticSshKey}`,
    "-o IdentitiesOnly=yes",
    "-o BatchMode=yes",
    "-o StrictHostKeyChecking=yes",
    `-o UserKnownHostsFile=${cfg.knownHosts}`,
    "-o LogLevel=ERROR",
  ].join(" ");
}

/**
 * Build the argv for a restic call. Pure, so the invariant is testable without
 * spawning anything.
 */
export function buildResticArgv(verb, args = [], cfg = config()) {
  return [
    "--repo",
    cfg.resticRepo,
    "--no-lock",
    "-o",
    `sftp.args=${sftpArgs(cfg)}`,
    verb,
    ...args,
  ];
}

// One process at a time, for the whole process. A refresh storm must not spawn
// ten concurrent scans of a 23 G repo on the box that just finished a backup.
let chain = Promise.resolve();

function withMutex(fn) {
  const run = chain.then(fn, fn);
  // Keep the chain alive regardless of this call's outcome.
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// Node's default stdout cap is 1 MiB, which a large `restic ls --recursive`
// blows through. The default here is generous for small reads; callers that
// legitimately stream more (coverage's per-directory walks) pass their own.
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

function execRestic(argv, { timeoutMs, maxBuffer, env }) {
  return new Promise((resolve, reject) => {
    execFile(
      "restic",
      argv,
      { timeout: timeoutMs, maxBuffer: maxBuffer ?? DEFAULT_MAX_BUFFER, env },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr
            ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}`
            : "";
          reject(
            new Error(
              `restic failed (${error.code ?? error.message})${detail}`,
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Run one read-only restic command and return its stdout.
 * @param {keyof typeof ResticVerb} verbName
 */
export async function runRestic(verbName, args = [], overrides = {}) {
  const verb = ResticVerb[verbName];
  assertVerb(verb);
  const cfg = overrides.cfg ?? config();
  const argv = buildResticArgv(verb, args, cfg);
  const env = {
    ...process.env,
    // Passed through the environment, never argv: argv is logged, /proc is
    // world-readable, and this is the repo password.
    RESTIC_PASSWORD: cfg.resticPassword,
    ...(overrides.env ?? {}),
  };
  return withMutex(() =>
    execRestic(argv, {
      timeoutMs: overrides.timeoutMs ?? cfg.resticTimeoutMs,
      maxBuffer: overrides.maxBuffer,
      env,
    }),
  );
}

export async function listSnapshots(cfg = config()) {
  return JSON.parse(
    (await runRestic("SNAPSHOTS", ["--json"], { cfg })) || "[]",
  );
}

export async function repoStats(cfg = config()) {
  // raw-data = bytes actually stored, which is what `repo_bytes` means. The
  // default mode reports restore-size, a different (larger) number.
  return JSON.parse(
    // A cold stats walks every pack file: ~20 s on ryzen, i.e. exactly the
    // default subprocess timeout. Longer leash for this verb only.
    (await runRestic("STATS", ["--json", "--mode", "raw-data"], {
      cfg,
      timeoutMs: 90_000,
    })) || "{}",
  );
}

/**
 * List a snapshot's tree at `path`.
 *
 * `--recursive` is opt-in in restic: without it the command prints the named
 * directory and its immediate children, which is the cheap discovery call
 * coverage uses to find the top-level entries of /srv. With it, the whole
 * subtree is printed (one JSON node per line).
 *
 * @param {string} snapshotId
 * @param {string} path absolute path inside the snapshot
 * @param {{recursive?: boolean, timeoutMs?: number, maxBuffer?: number}} [options]
 */
export async function lsSnapshotJson(
  snapshotId,
  path,
  { recursive = true, timeoutMs, maxBuffer, cfg } = {},
) {
  const args = ["--json"];
  if (recursive) args.push("--recursive");
  args.push(snapshotId, path);
  const overrides = { cfg };
  if (timeoutMs !== undefined) overrides.timeoutMs = timeoutMs;
  if (maxBuffer !== undefined) overrides.maxBuffer = maxBuffer;
  return runRestic("LS", args, overrides);
}

export async function resticVersion(cfg = config()) {
  const raw = (await runRestic("VERSION", ["--json"], { cfg })).trim();
  try {
    return JSON.parse(raw).version ?? raw;
  } catch {
    return raw; // a stub or an older restic that ignores --json
  }
}
