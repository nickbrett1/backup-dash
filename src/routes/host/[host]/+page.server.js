import { requireHost } from "$lib/host-route.js";
import { statusReader } from "$lib/status.js";

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);
  try {
    return {
      host: { id: cfg.hostId, label: cfg.hostLabel },
      status: await statusReader(cfg.hostId).getStatus(),
      loadError: null,
    };
  } catch (error) {
    return {
      host: { id: cfg.hostId, label: cfg.hostLabel },
      status: null,
      loadError: error instanceof Error ? error.message : String(error),
    };
  }
}
