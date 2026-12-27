// Runtime configuration, read lazily from the environment.
//
// Deliberately lazy: tests and the dev container override these between
// imports, and adapter-node passes process.env through untouched at runtime.
//
// Multi-host: HOSTS=ryzen,hub names the hosts. The unprefixed variables
// (STATE_FILE, DAG_FILE, ...) describe the first/default host so an existing
// single-host deployment needs no changes. Every other host gets a prefix
// (HUB_STATE_FILE, HUB_DAG_FILE, ...). With HOSTS unset there is one implicit
// host named `default` and the behaviour is identical to before multi-host.

import { readFileSync } from "node:fs";

const DEFAULTS = {
  STATE_FILE: "/backup/state/last_success.json",
  BACKUP_DIR: "/backup",

  RESTIC_REPO: "sftp:restic@192.168.1.2:/restic-target/um790",
  RESTIC_SSH_KEY: "/secrets/id_restic_ed25519",
  // The NAS sshd answers on 22 and 2222; the pipeline uses 2222.
  RESTIC_PORT: "2222",
  // eslint-disable-next-line sonarjs/no-hardcoded-ip -- see RESTIC_REPO above
  NAS_HOST: "192.168.1.2",
  NAS_PORT: "2222",
  NAS_SSH_KEY: "/secrets/id_nas_ed25519",
  NAS_USER: "nick",
  NAS_SHARE: "restic-target",
  DAG_FILE: "/dagu/dags/um790-backup.yaml",
  SUSPEND_FILE: "/dagu/suspend/um790-backup",
  NEXT_RUN_CRON: "30 3 * * *",
  HISTORY_PATH: "/data/history.jsonl",
  KNOWN_HOSTS: "/app/known_hosts",
  TZ: "America/New_York",
  CACHE_TTL_MS: "60000",
  // Coverage walks the snapshot one top-level directory at a time; that is far
  // more than one 20 s restic call, so it gets its own longer TTL and timeout.
  COVERAGE_TTL_MS: "3600000",
  COVERAGE_TIMEOUT_MS: "180000",
  // `restic ls --recursive` prints one JSON node per file. The largest
  // top-level directory (all container data) exceeds Node's default
  // child-process buffer, so coverage's ls calls get a much larger cap.
  COVERAGE_LS_MAX_BUFFER_BYTES: "536870912",
  // The backup run may precompute the dataset report and drop it here; it is
  // read through the read-only /backup mount, so it costs the page nothing.
  COVERAGE_MANIFEST_PATH: "/backup/coverage/latest.json",
  // Where this process persists its own last good report. /data is the only
  // writable volume (the same one history.jsonl uses), so a container restart
  // does not empty the cache.
  COVERAGE_CACHE_PATH: "/data/coverage.json",
  RESTIC_TIMEOUT_MS: "20000",
  NAS_TIMEOUT_MS: "20000",
  // How long after the next scheduled run we tolerate silence before calling
  // the backup stale. The 03:30 job takes ~13 minutes, so three hours is
  // generous without hiding a missed night.
  GRACE_MINUTES: "180",
};

// Keys that belong to one host. For a non-first host an unprefixed variable
// must never leak across: reading ryzen's state file as hub's would report a
// false healthy backup. Global settings (TZ, KNOWN_HOSTS, NAS_*, timeouts,
// cache TTLs) are shared and may be overridden per-host with the same prefix.
const PER_HOST_KEYS = new Set([
  "STATE_FILE",
  "BACKUP_DIR",
  "RESTIC_REPO",
  "RESTIC_SSH_KEY",
  "DAG_FILE",
  "SUSPEND_FILE",
  "NEXT_RUN_CRON",
  "GRACE_MINUTES",
  "HISTORY_PATH",
  "COVERAGE_MANIFEST_PATH",
  "COVERAGE_CACHE_PATH",
  "LABEL",
]);

function hostPrefix(id) {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/**
 * Parse HOSTS. With it unset there is one implicit host, `default`, and the
 * old unprefixed-only behaviour applies. Duplicates and blank entries are
 * dropped; ids are normalised to lowercase so URLs and env prefixes agree.
 */
function parseHosts() {
  const raw = process.env.HOSTS;
  if (!raw || !raw.trim()) {
    return [{ id: "default", prefix: null, isFirst: true, implicit: true }];
  }
  const ids = [];
  for (const part of raw.split(",")) {
    const id = part.trim().toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9_-]*$/.test(id) || ids.includes(id)) {
      continue;
    }
    ids.push(id);
  }
  if (!ids.length) {
    return [{ id: "default", prefix: null, isFirst: true, implicit: true }];
  }
  return ids.map((id, index) => ({
    id,
    prefix: hostPrefix(id),
    isFirst: index === 0,
    implicit: false,
  }));
}

function findHost(hostId) {
  return parseHosts().find((host) => host.id === hostId) ?? null;
}

function readEnv(key, host) {
  const prefixed = host.prefix
    ? process.env[`${host.prefix}_${key}`]
    : undefined;
  if (prefixed !== undefined && prefixed !== "") return prefixed;

  // The unprefixed variable belongs to the first/default host, or to any host
  // for a genuinely global setting.
  const inheritsPlain =
    host.isFirst || host.implicit || !PER_HOST_KEYS.has(key);
  if (inheritsPlain) {
    const plain = process.env[key];
    if (plain !== undefined && plain !== "") return plain;
  }
  return undefined;
}

/**
 * Defaults for a non-first host point at that host's own read-only mount
 * namespace (`/hub/state/...`, `/hub/dags/hub-backup.yaml`, ...) and derive its
 * own /data files. That way a missing HUB_* variable degrades that host instead
 * of silently reading the ryzen mounts. RESTIC_REPO has no safe derivation, so
 * it defaults to empty: restic fails loudly (degraded panel) rather than
 * looking at the wrong repository.
 */
function hostDefaults(key, host) {
  if (!host.isFirst && !host.implicit) {
    switch (key) {
      case "STATE_FILE":
        return `/${host.id}/state/last_success.json`;
      case "DAG_FILE":
        return `/${host.id}/dags/${host.id}-backup.yaml`;
      case "SUSPEND_FILE":
        return `/${host.id}/suspend/${host.id}-backup`;
      case "BACKUP_DIR":
        return `/${host.id}/backup`;
      case "RESTIC_REPO":
        return "";
      case "HISTORY_PATH":
        return `/data/history-${host.id}.jsonl`;
      case "COVERAGE_MANIFEST_PATH":
        return `/${host.id}/coverage/latest.json`;
      case "COVERAGE_CACHE_PATH":
        return `/data/coverage-${host.id}.json`;
      case "RESTIC_SSH_KEY":
        return DEFAULTS.RESTIC_SSH_KEY;
      default:
        return DEFAULTS[key];
    }
  }
  return DEFAULTS[key];
}

function read(key, host) {
  return readEnv(key, host) ?? hostDefaults(key, host);
}

function readInt(key, host) {
  const raw = read(key, host);
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed)) return parsed;
  const fallback = hostDefaults(key, host);
  const parsedFallback = Number.parseInt(fallback, 10);
  return Number.isFinite(parsedFallback) ? parsedFallback : 0;
}

function readPasswordFile(path) {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Repo password: prefixed env > prefixed password file > (first/default host
 * only) unprefixed RESTIC_PASSWORD / RESTIC_PASSWORD_FILE. A non-first host
 * never falls back to ryzen's password env.
 */
function readPassword(host) {
  const prefix = host.prefix;
  const direct = prefix ? process.env[`${prefix}_RESTIC_PASSWORD`] : undefined;
  if (direct) return direct;
  const file = prefix
    ? process.env[`${prefix}_RESTIC_PASSWORD_FILE`]
    : undefined;
  if (file) return readPasswordFile(file);

  if (host.isFirst || host.implicit) {
    if (process.env.RESTIC_PASSWORD) return process.env.RESTIC_PASSWORD;
    if (process.env.RESTIC_PASSWORD_FILE) {
      return readPasswordFile(process.env.RESTIC_PASSWORD_FILE);
    }
  }
  return "";
}

function buildConfig(host) {
  return {
    hostId: host.id,
    hostLabel: readEnv("LABEL", host) ?? host.id,
    stateFile: read("STATE_FILE", host),
    backupDir: read("BACKUP_DIR", host),
    resticRepo: read("RESTIC_REPO", host),
    resticSshKey: read("RESTIC_SSH_KEY", host),
    resticPort: read("RESTIC_PORT", host),
    resticPassword: readPassword(host),
    nasHost: read("NAS_HOST", host),
    nasPort: readInt("NAS_PORT", host),
    nasSshKey: read("NAS_SSH_KEY", host),
    nasUser: read("NAS_USER", host),
    nasShare: read("NAS_SHARE", host),
    dagFile: read("DAG_FILE", host),
    suspendFile: read("SUSPEND_FILE", host),
    nextRunCron: read("NEXT_RUN_CRON", host),
    historyPath: read("HISTORY_PATH", host),
    knownHosts: read("KNOWN_HOSTS", host),
    timeZone: read("TZ", host),
    cacheTtlMs: readInt("CACHE_TTL_MS", host),
    coverageTtlMs: readInt("COVERAGE_TTL_MS", host),
    coverageTimeoutMs: readInt("COVERAGE_TIMEOUT_MS", host),
    coverageLsMaxBufferBytes: readInt("COVERAGE_LS_MAX_BUFFER_BYTES", host),
    coverageManifestPath: read("COVERAGE_MANIFEST_PATH", host),
    coverageCachePath: read("COVERAGE_CACHE_PATH", host),
    resticTimeoutMs: readInt("RESTIC_TIMEOUT_MS", host),
    nasTimeoutMs: readInt("NAS_TIMEOUT_MS", host),
    graceMinutes: readInt("GRACE_MINUTES", host),
  };
}

/** Ordered host list, for the landing page and navigation. */
export function listHosts() {
  return parseHosts().map((host) => ({
    id: host.id,
    label: readEnv("LABEL", host) ?? host.id,
  }));
}

/** True when HOSTS names more than one host. */
export function isMultiHost() {
  return parseHosts().length > 1;
}

export function defaultHostId() {
  return parseHosts()[0].id;
}

/** Config for one host, or null when the id is not in HOSTS. */
export function getHostConfig(hostId) {
  const host = findHost(hostId);
  return host ? buildConfig(host) : null;
}

/**
 * Config for the default host (no argument) or a named host.
 * Throws on an unknown host id; routes validate with getHostConfig first.
 */
export function config(hostId) {
  if (hostId === undefined || hostId === null || hostId === "") {
    return buildConfig(parseHosts()[0]);
  }
  const host = findHost(hostId);
  if (!host) throw new Error(`unknown host: ${hostId}`);
  return buildConfig(host);
}
