import { requireHost } from "$lib/host-route.js";
import { statusReader } from "$lib/status.js";
import { getNasSnapshots } from "$lib/sources.js";

const MAX_SNAPSHOTS = 512;

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);
  const [status, nas] = await Promise.all([
    statusReader(cfg.hostId)
      .getStatus()
      .catch(() => null),
    getNasSnapshots(),
  ]);
  return { status, nas, maxSnapshots: MAX_SNAPSHOTS, share: cfg.nasShare };
}
