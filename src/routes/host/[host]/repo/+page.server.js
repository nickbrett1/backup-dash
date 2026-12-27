import { requireHost } from "$lib/host-route.js";
import { getRestic } from "$lib/sources.js";
import { statusReader } from "$lib/status.js";

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);
  const [status, restic] = await Promise.all([
    statusReader(cfg.hostId)
      .getStatus()
      .catch(() => null),
    getRestic(cfg.hostId),
  ]);
  return { status, restic, host: { id: cfg.hostId, label: cfg.hostLabel } };
}
