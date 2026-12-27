# Multi-host backup-dash

backup-dash can show more than one backup host in one UI: the ryzen (um790)
backup and the hub backup. With `HOSTS` unset nothing changes — the existing
unprefixed environment variables and every existing route behave exactly as
before.

## Configuration

`HOSTS` is a comma-separated, ordered list of host ids:

```dotenv
HOSTS=ryzen,hub
```

- The **first** host (here `ryzen`) is the default host. The existing
  unprefixed variables (`STATE_FILE`, `DAG_FILE`, `SUSPEND_FILE`, `RESTIC_REPO`,
  `RESTIC_PASSWORD`, `NEXT_RUN_CRON`, `GRACE_MINUTES`, `HISTORY_PATH`, ...)
  describe it. It can also be overridden with its own prefix
  (`RYZEN_STATE_FILE`, ...).
- Every other host uses a prefix derived from its id, uppercased with
  non-alphanumerics replaced by `_`: `hub` → `HUB_`.
- **Per-host variables** (never inherited from the unprefixed vars by a
  non-first host, so ryzen data can never be read as hub data):
  `STATE_FILE`, `BACKUP_DIR`, `RESTIC_REPO`, `RESTIC_SSH_KEY`,
  `RESTIC_PASSWORD` / `RESTIC_PASSWORD_FILE`, `DAG_FILE`, `SUSPEND_FILE`,
  `NEXT_RUN_CRON`, `GRACE_MINUTES`, `HISTORY_PATH`, `COVERAGE_MANIFEST_PATH`,
  `COVERAGE_CACHE_PATH`, `LABEL`.
- **Global variables** are shared by default and can still be overridden with a
  prefix when needed: `TZ`, `KNOWN_HOSTS`, `RESTIC_PORT`, `NAS_*`, timeouts and
  cache TTLs, `COVERAGE_*` TTL/timeout/buffer settings.

When a non-first host omits a per-host variable, its defaults point at its own
read-only mount namespace and its own `/data` files rather than at ryzen's:

| Variable                 | Default for host `<id>`                                   |
| ------------------------ | --------------------------------------------------------- |
| `STATE_FILE`             | `/<id>/state/last_success.json`                           |
| `DAG_FILE`               | `/<id>/dags/<id>-backup.yaml`                             |
| `SUSPEND_FILE`           | `/<id>/suspend/<id>-backup`                               |
| `BACKUP_DIR`             | `/<id>/backup`                                            |
| `COVERAGE_MANIFEST_PATH` | `/<id>/coverage/latest.json`                              |
| `COVERAGE_CACHE_PATH`    | `/data/coverage-<id>.json`                                |
| `HISTORY_PATH`           | `/data/history-<id>.jsonl`                                |
| `RESTIC_REPO`            | empty → restic fails degraded, never reads the wrong repo |

## Routes

| Route                              | Purpose                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| `/`                                | single-host: original status page · multi-host: host overview |
| `/host/<id>`                       | per-host status page (same cards/charts as `/`)               |
| `/host/<id>/tile`                  | per-host Homepage tile                                        |
| `/host/<id>/repo`                  | per-host restic repo view                                     |
| `/host/<id>/contents`              | per-host staging contents                                     |
| `/host/<id>/coverage`              | per-host snapshot coverage                                    |
| `/host/<id>/snapshots`             | NAS snapshots (shared NAS share)                              |
| `/tile`, `/repo`, `/contents`, ... | unchanged; always the default (first) host                    |
| `/api/status?host=<id>`            | debug JSON for a host; without `?host` the default host       |

The landing page (`/`) only reads state files, DAG files, suspend flags and
history — never restic or SSH — so it stays fast while the NAS is unreachable.
Overdue (`stale`) hosts get a highlighted card border and a stale badge.

## Ryzen mount + env contract

The hub's files are not on ryzen's filesystem, so expose them under
`/srv/docker/backup-dash/` and mount them read-only.

### Host files to prepare on ryzen

1. **State** — rsync `hub:/srv/.um790-backup/state/` into
   `/srv/docker/backup-dash/hub-state/` (e.g. on a timer every few minutes).
   The app reads `.../last_success.json` from it.
2. **DAG** — copy/sync `hub:/srv/docker/dagu/data/repo/dags/hub/hub-backup.yaml`
   into `/srv/docker/backup-dash/hub-dag/hub-backup.yaml`.
3. **Suspend flag** — expose
   `hub:/srv/docker/dagu/data/suspend/hub-backup` (sync its existence into
   `/srv/docker/backup-dash/hub-suspend/hub-backup`).
4. **Hub restic password** — either add `HUB_RESTIC_PASSWORD=...` to
   `/srv/.um790-backup/secrets/dashboard.env`, or (preferred) write the password
   alone to `/srv/.um790-backup/secrets/hub_restic_password` mode `0400`. The
   existing `/secrets:ro` mount covers the file; no new secret mount is needed.
5. **Restic key** — reuse `/srv/.um790-backup/secrets/id_restic_ed25519`
   (mounted as `/secrets/id_restic_ed25519`); the existing ryzen key is
   authorised for `sftp` as `restic` and can read
   `/restic-target/hub`.

### Required compose volumes

Every new mount is `:ro`; `/data` remains the only writable mount.

```yaml
volumes:
  - /srv/.um790-backup:/backup:ro
  - /srv/reader/docker/dagu/data/repo/dags/ryzen:/dagu/dags:ro
  - /srv/reader/docker/dagu/data/suspend:/dagu/suspend:ro
  - /srv/.um790-backup/secrets:/secrets:ro
  - /srv/docker/backup-dash/hub-state:/hub/state:ro
  - /srv/docker/backup-dash/hub-dag:/hub/dags:ro
  - /srv/docker/backup-dash/hub-suspend:/hub/suspend:ro
  - /srv/docker/backup-dash/data:/data
```

### Environment for `docker-compose.yml`

```yaml
environment:
  HOSTS: ${HOSTS:-ryzen,hub}

  # ryzen (first/default host) — existing unprefixed variables unchanged
  # STATE_FILE, DAG_FILE, SUSPEND_FILE, RESTIC_REPO, RESTIC_PASSWORD (env_file),
  # NEXT_RUN_CRON, GRACE_MINUTES, HISTORY_PATH, ...

  # hub
  HUB_LABEL: ${HUB_LABEL:-hub}
  HUB_STATE_FILE: ${HUB_STATE_FILE:-/hub/state/last_success.json}
  HUB_DAG_FILE: ${HUB_DAG_FILE:-/hub/dags/hub-backup.yaml}
  HUB_SUSPEND_FILE: ${HUB_SUSPEND_FILE:-/hub/suspend/hub-backup}
  HUB_RESTIC_REPO: ${HUB_RESTIC_REPO:-sftp:restic@192.168.1.2:/restic-target/hub}
  HUB_RESTIC_SSH_KEY: ${HUB_RESTIC_SSH_KEY:-/secrets/id_restic_ed25519}
  HUB_RESTIC_PASSWORD_FILE: ${HUB_RESTIC_PASSWORD_FILE:-/secrets/hub_restic_password}
  HUB_NEXT_RUN_CRON: "${HUB_NEXT_RUN_CRON:-30 4 * * *}"
  HUB_GRACE_MINUTES: ${HUB_GRACE_MINUTES:-180}
  HUB_HISTORY_PATH: ${HUB_HISTORY_PATH:-/data/history-hub.jsonl}
```

`HUB_RESTIC_PASSWORD` (in `dashboard.env`) works as an alternative to
`HUB_RESTIC_PASSWORD_FILE`; if both are set the env var wins. Do not put
`HUB_RESTIC_PASSWORD` in the compose `environment:` block because an entry
there overrides `env_file` and would blank it when the shell has not exported
it.

Optional mounts (not needed for the core status/detail view):

- Hub staging tree → `HUB_BACKUP_DIR` (default `/hub/backup`) for `/contents`.
- Hub coverage manifest → `HUB_COVERAGE_MANIFEST_PATH` (default
  `/hub/coverage/latest.json`) for `/coverage`; without it coverage falls back
  to reading the hub restic repo via `restic ls`.

See `deploy/docker-compose.multi-host.yml` for a complete example and
`deploy/README.md` for the existing single-host runbook.

## Read-only invariant

Unchanged for multi-host:

- every mount except `/data` is `:ro`;
- `security_opt: no-new-privileges:true`;
- no non-GET route or SvelteKit form action (`tests/no-write-path.test.js`);
- every restic call still carries `--no-lock` and uses the closed read-verb
  allowlist (`tests/restic-argv.test.js`);
- hub history/coverage cache are separate files under `/data` only.

## Tests

- `tests/config.test.js` — `HOSTS` parsing, first-host vs prefixed resolution,
  non-inheritance of per-host vars, derived defaults, password file, globals.
- `tests/multi-host.test.js` — landing overview load + rendering (overdue
  colouring and links), per-host routes, unknown-host 404, `api/status?host=`.
