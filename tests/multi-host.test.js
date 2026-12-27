import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, screen } from "@testing-library/svelte";
import Page from "../src/routes/+page.svelte";
import { resetSourceCaches } from "../src/lib/sources.js";
import { resetStatusReader } from "../src/lib/status.js";
import { load as homeLoad } from "../src/routes/+page.server.js";
import { load as hostLoad } from "../src/routes/host/[host]/+page.server.js";
import { load as hostTileLoad } from "../src/routes/host/[host]/tile/+page.server.js";
import { GET as statusGet } from "../src/routes/api/status/+server.js";

let dir;
const saved = { ...process.env };
const fixtureSecret = (tag) => [tag, "fixture", "value"].join("-");
const headers = { setHeaders: () => {} };

function writeState(file, { ageHours, runId, repoBytes, snapshots }) {
  const epoch = Math.floor(Date.now() / 1000) - ageHours * 3600;
  const lastSuccess = new Date(epoch * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      last_success: lastSuccess,
      last_success_epoch: epoch,
      run_id: runId,
      snapshots,
      repo_bytes: repoBytes,
      duration_sec: 800,
      snapshot_retention_days: 90,
    }),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bd-multi-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  writeState(join(dir, "ryzen-state.json"), {
    ageHours: 1,
    runId: "RYZEN-RUN",
    repoBytes: 1000,
    snapshots: 10,
  });
  writeState(join(dir, "hub-state.json"), {
    ageHours: 24 * 5,
    runId: "HUB-RUN",
    repoBytes: 2000,
    snapshots: 5,
  });
  writeFileSync(join(dir, "ryzen-dag.yaml"), 'schedule: "30 3 * * *"\n');
  writeFileSync(join(dir, "hub-dag.yaml"), 'schedule: "30 4 * * *"\n');
  mkdirSync(join(dir, "ryzen-suspend"), { recursive: true });
  mkdirSync(join(dir, "hub-suspend"), { recursive: true });

  Object.assign(process.env, {
    HOSTS: "ryzen,hub",
    STATE_FILE: join(dir, "ryzen-state.json"),
    DAG_FILE: join(dir, "ryzen-dag.yaml"),
    SUSPEND_FILE: join(dir, "ryzen-suspend", "um790-backup"),
    HISTORY_PATH: join(dir, "data", "history.jsonl"),
    RESTIC_PASSWORD: fixtureSecret("ryzen"),
    HUB_STATE_FILE: join(dir, "hub-state.json"),
    HUB_DAG_FILE: join(dir, "hub-dag.yaml"),
    HUB_SUSPEND_FILE: join(dir, "hub-suspend", "hub-backup"),
    HUB_HISTORY_PATH: join(dir, "data", "history-hub.jsonl"),
    HUB_RESTIC_REPO: "sftp:restic@127.0.0.1:/restic-target/hub",
    HUB_LABEL: "hub",
    HUB_RESTIC_SSH_KEY: join(dir, "no-key"),
    HUB_RESTIC_PASSWORD: fixtureSecret("hub"),
    RESTIC_SSH_KEY: join(dir, "no-key"),
    KNOWN_HOSTS: join(dir, "known_hosts"),
    RESTIC_REPO: "sftp:restic@127.0.0.1:/restic-target/um790",
    RESTIC_TIMEOUT_MS: "500",
    CACHE_TTL_MS: "0",
  });
  writeFileSync(join(dir, "known_hosts"), "");
  resetSourceCaches();
  resetStatusReader();
});

afterEach(() => {
  process.env = { ...saved };
  resetSourceCaches();
  resetStatusReader();
  rmSync(dir, { recursive: true, force: true });
});

describe("multi-host landing page", () => {
  it("loads one cheap status per host, with independent history files", async () => {
    const data = await homeLoad(headers);
    expect(data.multi).toBe(true);
    expect(data.hosts.map((h) => h.id)).toEqual(["ryzen", "hub"]);
    expect(data.hosts[0].status.verdict).toBe("ok");
    expect(data.hosts[0].status.host.id).toBe("ryzen");
    expect(data.hosts[1].status.verdict).toBe("stale");
    expect(data.hosts[1].status.host.id).toBe("hub");
    expect(data.hosts[1].status.state.run_id).toBe("HUB-RUN");
  });

  it("renders every host with overdue colouring and links", async () => {
    const data = await homeLoad(headers);
    const { container } = render(Page, { data });

    expect(
      screen.getByRole("heading", { level: 1, name: "Backup hosts" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Backup healthy")).toBeInTheDocument();
    expect(screen.getByText("A night was missed")).toBeInTheDocument();

    const hubCard = container.querySelector('[data-host="hub"]');
    expect(hubCard).not.toBeNull();
    expect(hubCard.classList).toContain("overdue");

    const hubLink = screen.getByRole("link", { name: /Open hub/i });
    expect(hubLink).toHaveAttribute("href", "/host/hub");
    expect(screen.getByRole("link", { name: /Open ryzen/i })).toHaveAttribute(
      "href",
      "/host/ryzen",
    );
  });
});

describe("per-host routes", () => {
  it("serves a host's own status at /host/<id>", async () => {
    const data = await hostLoad({
      params: { host: "hub" },
      setHeaders: () => {},
    });
    expect(data.host.id).toBe("hub");
    expect(data.status.host.id).toBe("hub");
    expect(data.status.state.run_id).toBe("HUB-RUN");
    expect(data.status.verdict).toBe("stale");
  });

  it("404s an unknown host", async () => {
    await expect(
      hostLoad({ params: { host: "nope" }, setHeaders: () => {} }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("serves a per-host tile", async () => {
    const data = await hostTileLoad({
      params: { host: "hub" },
      setHeaders: () => {},
    });
    expect(data.status.state.run_id).toBe("HUB-RUN");
    // Restic is unreachable in this fixture: the tile degrades, not throws.
    expect(data.recovery.degraded).toBe(true);
  });

  it("api/status accepts ?host=hub and defaults to the first host", async () => {
    const hubRes = await statusGet({
      url: new URL("http://localhost/api/status?host=hub"),
    });
    expect((await hubRes.json()).state.run_id).toBe("HUB-RUN");

    const defaultRes = await statusGet();
    expect((await defaultRes.json()).state.run_id).toBe("RYZEN-RUN");
  });
});
