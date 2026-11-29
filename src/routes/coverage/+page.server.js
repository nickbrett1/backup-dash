import { getCoverage } from "$lib/sources.js";

export async function load({ setHeaders }) {
  setHeaders({ "cache-control": "no-store" });
  const coverage = await getCoverage();
  return { coverage };
}
