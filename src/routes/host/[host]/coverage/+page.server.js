import { requireHost } from "$lib/host-route.js";
import { getCoverage } from "$lib/sources.js";

export async function load({ params, setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const cfg = requireHost(params.host);
  const coverage = await getCoverage(cfg.hostId);
  return { coverage };
}
