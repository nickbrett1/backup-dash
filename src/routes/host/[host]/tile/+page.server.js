import { requireHost } from "$lib/host-route.js";
import { statusReader } from "$lib/status.js";
import { getSnapshotList } from "$lib/sources.js";

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);

  const [status, recovery] = await Promise.all([
    statusReader(cfg.hostId)
      .getStatus()
      .catch(() => null),
    getSnapshotList(cfg.hostId).catch(() => null),
  ]);

  return { status, recovery, timeZone: cfg.timeZone };
}
