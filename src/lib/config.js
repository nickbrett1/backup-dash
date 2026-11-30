// Runtime configuration, read lazily from the environment.
//
// Deliberately lazy: tests and the dev container override these between
// imports, and adapter-node passes process.env through untouched at runtime.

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

function read(key) {
  const value = process.env[key];
  return value === undefined || value === "" ? DEFAULTS[key] : value;
}

function readInt(key) {
  const parsed = Number.parseInt(read(key), 10);
  return Number.isFinite(parsed) ? parsed : Number.parseInt(DEFAULTS[key], 10);
}

export function config() {
  return {
    stateFile: read("STATE_FILE"),
    backupDir: read("BACKUP_DIR"),
    resticRepo: read("RESTIC_REPO"),
    resticSshKey: read("RESTIC_SSH_KEY"),
    resticPort: read("RESTIC_PORT"),
    resticPassword: process.env.RESTIC_PASSWORD || "",
    nasHost: read("NAS_HOST"),
    nasPort: readInt("NAS_PORT"),
    nasSshKey: read("NAS_SSH_KEY"),
    nasUser: read("NAS_USER"),
    nasShare: read("NAS_SHARE"),
    dagFile: read("DAG_FILE"),
    suspendFile: read("SUSPEND_FILE"),
    nextRunCron: read("NEXT_RUN_CRON"),
    historyPath: read("HISTORY_PATH"),
    knownHosts: read("KNOWN_HOSTS"),
    timeZone: read("TZ"),
    cacheTtlMs: readInt("CACHE_TTL_MS"),
    coverageTtlMs: readInt("COVERAGE_TTL_MS"),
    coverageTimeoutMs: readInt("COVERAGE_TIMEOUT_MS"),
    coverageLsMaxBufferBytes: readInt("COVERAGE_LS_MAX_BUFFER_BYTES"),
    coverageManifestPath: read("COVERAGE_MANIFEST_PATH"),
    coverageCachePath: read("COVERAGE_CACHE_PATH"),
    resticTimeoutMs: readInt("RESTIC_TIMEOUT_MS"),
    nasTimeoutMs: readInt("NAS_TIMEOUT_MS"),
    graceMinutes: readInt("GRACE_MINUTES"),
  };
}
