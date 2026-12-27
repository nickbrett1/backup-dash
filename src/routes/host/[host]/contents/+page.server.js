import { requireHost } from "$lib/host-route.js";
import { statusReader } from "$lib/status.js";
import { getContents } from "$lib/sources.js";

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);
  const [status, contents] = await Promise.all([
    statusReader(cfg.hostId)
      .getStatus()
      .catch(() => null),
    getContents(cfg.hostId),
  ]);
  return { status, contents };
}
