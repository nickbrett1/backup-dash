import { isMultiHost, listHosts } from "$lib/config.js";
import { statusReader } from "$lib/status.js";

export async function load({ setHeaders }) {
  setHeaders({ "cache-control": "no-store" });

  if (isMultiHost()) {
    // The landing page is the cheap status for every host: state file + DAG +
    // suspend + history only. It deliberately does not touch restic or SSH.
    const hosts = await Promise.all(
      listHosts().map(async (host) => {
        try {
          return {
            id: host.id,
            label: host.label,
            status: await statusReader(host.id).getStatus(),
            loadError: null,
          };
        } catch (error) {
          return {
            id: host.id,
            label: host.label,
            status: null,
            loadError: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
    return { multi: true, hosts };
  }

  try {
    return {
      status: await statusReader().getStatus(),
      loadError: null,
    };
  } catch (error) {
    // Nothing on this page may 500 because a source misbehaved.
    return {
      status: null,
      loadError: error instanceof Error ? error.message : String(error),
    };
  }
}
