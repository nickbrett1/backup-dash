// Shared guard for the per-host routes: a host id from the URL must be one of
// the configured hosts, otherwise 404 rather than silently showing the default.

import { error } from "@sveltejs/kit";
import { getHostConfig } from "./config.js";

export function requireHost(hostId) {
  const cfg = getHostConfig(hostId);
  if (!cfg) throw error(404, `unknown host: ${hostId}`);
  return cfg;
}
