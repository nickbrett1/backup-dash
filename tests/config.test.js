import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  config,
  defaultHostId,
  getHostConfig,
  isMultiHost,
  listHosts,
} from "../src/lib/config.js";

const saved = { ...process.env };
// Test fixtures only: built at runtime so no secret-shaped literal sits in the source.
const fixtureSecret = (tag) => [tag, "fixture", "value"].join("-");
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bd-config-"));
  // Start every test from a clean known environment: delete the variables this
  // module reads instead of inheriting whatever the dev shell exported.
  for (const key of Object.keys(process.env)) {
    if (
      key === "HOSTS" ||
      key === "STATE_FILE" ||
      key === "DAG_FILE" ||
      key === "SUSPEND_FILE" ||
      key === "HISTORY_PATH" ||
      key === "RESTIC_REPO" ||
      key === "RESTIC_PASSWORD" ||
      key === "RESTIC_PASSWORD_FILE" ||
      key === "RESTIC_SSH_KEY" ||
      key === "BACKUP_DIR" ||
      key === "NEXT_RUN_CRON" ||
      key === "GRACE_MINUTES" ||
      key === "LABEL" ||
      key === "TZ" ||
      key === "KNOWN_HOSTS" ||
      key === "RESTIC_PORT" ||
      key === "COVERAGE_CACHE_PATH" ||
      key === "COVERAGE_MANIFEST_PATH"
    ) {
      delete process.env[key];
    }
  }
  for (const key of Object.keys(process.env)) {
    if (/^(RYZEN|HUB)_/.test(key)) delete process.env[key];
  }
});

afterEach(() => {
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

describe("multi-host config", () => {
  it("with HOSTS unset keeps the single implicit default host", () => {
    process.env.STATE_FILE = "/tmp/custom-state.json";
    const legacyPassword = fixtureSecret("legacy");
    process.env.RESTIC_PASSWORD = legacyPassword;

    expect(isMultiHost()).toBe(false);
    expect(defaultHostId()).toBe("default");
    expect(listHosts()).toEqual([{ id: "default", label: "default" }]);

    const cfg = config();
    expect(cfg.hostId).toBe("default");
    expect(cfg.stateFile).toBe("/tmp/custom-state.json");
    expect(cfg.dagFile).toBe("/dagu/dags/um790-backup.yaml");
    expect(cfg.historyPath).toBe("/data/history.jsonl");
    expect(cfg.resticPassword).toBe(legacyPassword);
    expect(cfg.resticRepo).toBe("sftp:restic@192.168.1.2:/restic-target/um790");
  });

  it("with one HOSTS entry is still single-host but names the host", () => {
    process.env.HOSTS = "ryzen";
    process.env.STATE_FILE = "/ryzen/state.json";
    expect(isMultiHost()).toBe(false);
    expect(defaultHostId()).toBe("ryzen");
    expect(config().hostId).toBe("ryzen");
    expect(config().stateFile).toBe("/ryzen/state.json");
  });

  it("applies unprefixed vars to the first host and prefixed vars to others", () => {
    process.env.HOSTS = "ryzen,hub";
    process.env.STATE_FILE = "/backup/state/last_success.json";
    process.env.RESTIC_REPO = "sftp:restic@nas:/restic-target/um790";
    const ryzenPassword = fixtureSecret("ryzen");
    process.env.RESTIC_PASSWORD = ryzenPassword;
    process.env.DAG_FILE = "/dagu/dags/um790-backup.yaml";
    process.env.HISTORY_PATH = "/data/history.jsonl";

    process.env.HUB_STATE_FILE = "/hub/state/last_success.json";
    process.env.HUB_DAG_FILE = "/hub/dags/hub-backup.yaml";
    process.env.HUB_SUSPEND_FILE = "/hub/suspend/hub-backup";
    process.env.HUB_RESTIC_REPO = "sftp:restic@nas:/restic-target/hub";
    process.env.HUB_NEXT_RUN_CRON = "30 4 * * *";
    process.env.HUB_GRACE_MINUTES = "120";
    process.env.HUB_LABEL = "Hub";
    process.env.HUB_HISTORY_PATH = "/data/history-hub.jsonl";
    process.env.RESTIC_PASSWORD_FILE = join(dir, "hub-password");

    expect(isMultiHost()).toBe(true);
    expect(listHosts()).toEqual([
      { id: "ryzen", label: "ryzen" },
      { id: "hub", label: "Hub" },
    ]);

    const ryzen = config();
    expect(ryzen.hostId).toBe("ryzen");
    expect(ryzen.stateFile).toBe("/backup/state/last_success.json");
    expect(ryzen.resticRepo).toBe("sftp:restic@nas:/restic-target/um790");
    expect(ryzen.resticPassword).toBe(ryzenPassword);
    expect(ryzen.nextRunCron).toBe("30 3 * * *");
    expect(ryzen.graceMinutes).toBe(180);

    const hub = getHostConfig("hub");
    expect(hub).not.toBeNull();
    expect(hub.stateFile).toBe("/hub/state/last_success.json");
    expect(hub.dagFile).toBe("/hub/dags/hub-backup.yaml");
    expect(hub.suspendFile).toBe("/hub/suspend/hub-backup");
    expect(hub.resticRepo).toBe("sftp:restic@nas:/restic-target/hub");
    expect(hub.nextRunCron).toBe("30 4 * * *");
    expect(hub.graceMinutes).toBe(120);
    expect(hub.hostLabel).toBe("Hub");
    expect(hub.historyPath).toBe("/data/history-hub.jsonl");
    // The hub must never inherit ryzen's password.
    expect(hub.resticPassword).toBe("");
  });

  it("derives safe per-host defaults when HUB_* vars are omitted", () => {
    process.env.HOSTS = "ryzen,hub";
    process.env.STATE_FILE = "/ryzen/state/last_success.json";
    process.env.RESTIC_REPO = "sftp:restic@nas:/restic-target/um790";
    process.env.RESTIC_PASSWORD = fixtureSecret("ryzen");

    const hub = getHostConfig("hub");
    expect(hub.stateFile).toBe("/hub/state/last_success.json");
    expect(hub.dagFile).toBe("/hub/dags/hub-backup.yaml");
    expect(hub.suspendFile).toBe("/hub/suspend/hub-backup");
    // No safe derivation for the repo: empty forces restic to fail (degraded)
    // rather than silently reading ryzen's repository.
    expect(hub.resticRepo).toBe("");
    expect(hub.historyPath).toBe("/data/history-hub.jsonl");
    expect(hub.coverageCachePath).toBe("/data/coverage-hub.json");
    expect(hub.coverageManifestPath).toBe("/hub/coverage/latest.json");
    expect(hub.resticPassword).toBe("");
  });

  it("lets the first host use its own prefixed override over the unprefixed var", () => {
    process.env.HOSTS = "ryzen,hub";
    process.env.STATE_FILE = "/unprefixed.json";
    process.env.RYZEN_STATE_FILE = "/ryzen-prefixed.json";
    expect(config().stateFile).toBe("/ryzen-prefixed.json");
  });

  it("shares global settings with every host and allows per-host overrides", () => {
    process.env.HOSTS = "ryzen,hub";
    process.env.TZ = "America/Chicago";
    process.env.KNOWN_HOSTS = "/app/known_hosts";
    process.env.RESTIC_PORT = "2222";
    process.env.HUB_RESTIC_PORT = "2200";
    process.env.HUB_TZ = "UTC";

    const ryzen = config();
    const hub = getHostConfig("hub");
    expect(ryzen.timeZone).toBe("America/Chicago");
    expect(ryzen.knownHosts).toBe("/app/known_hosts");
    expect(ryzen.resticPort).toBe("2222");
    expect(hub.timeZone).toBe("UTC");
    expect(hub.knownHosts).toBe("/app/known_hosts");
    expect(hub.resticPort).toBe("2200");
  });

  it("reads the hub repo password from a mounted file", () => {
    process.env.HOSTS = "ryzen,hub";
    const passwordFile = join(dir, "hub_restic_password");
    const hubPassword = fixtureSecret("hub");
    writeFileSync(passwordFile, `${hubPassword}\n`);
    process.env.HUB_RESTIC_PASSWORD_FILE = passwordFile;

    expect(getHostConfig("hub").resticPassword).toBe(hubPassword);

    // A direct env var wins over the file.
    const envPassword = fixtureSecret("from-env");
    process.env.HUB_RESTIC_PASSWORD = envPassword;
    expect(getHostConfig("hub").resticPassword).toBe(envPassword);
  });

  it("returns null / throws for an unknown host id", () => {
    process.env.HOSTS = "ryzen,hub";
    expect(getHostConfig("nope")).toBeNull();
    expect(() => config("nope")).toThrow(/unknown host/);
  });
});
