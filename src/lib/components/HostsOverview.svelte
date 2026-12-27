<script>
  import { formatBytes } from "$lib/status.js";

  let { data } = $props();
  const hosts = $derived(data.hosts ?? []);

  const VERDICT_TEXT = {
    ok: "Backup healthy",
    stale: "A night was missed",
    suspended: "Backup suspended",
    unknown: "Cannot read state",
  };
</script>

<svelte:head><title>backup-dash — hosts</title></svelte:head>

<h1>Backup hosts</h1>
<p class="sub">
  Every configured host, newest state first. Select a host for its full
  dashboard, tile, repository and coverage views.
</p>

{#if !hosts.length}
  <div class="card degraded">
    <h2>No hosts configured</h2>
    <p class="empty">Set HOSTS to a comma-separated list of host ids.</p>
  </div>
{:else}
  <div class="grid">
    {#each hosts as host (host.id)}
      <div
        class="card host-card"
        class:overdue={host.status?.verdict === "stale"}
        data-host={host.id}
      >
        <h2>{host.label ?? host.id}</h2>
        {#if !host.status}
          <div class="value" style="font-size:18px">unavailable</div>
          <div class="foot">{host.loadError ?? "status could not be read"}</div>
        {:else}
          <div style="margin-top:10px">
            <span class="badge {host.status.verdict}"
              >{VERDICT_TEXT[host.status.verdict] ?? host.status.verdict}</span
            >
          </div>
          <div class="value" style="font-size:20px">
            {host.status.verdict === "unknown" ? "—" : (host.status.age ?? "—")}
          </div>
          <div class="foot">
            {#if host.status.verdict === "unknown"}
              {host.status.unknown_reason ?? "state file not readable"}
            {:else}
              last success
              {#if host.status.state?.last_success}
                ({host.status.state.last_success})
              {/if}
            {/if}
          </div>
          <div class="foot">
            {#if Number.isFinite(host.status.state?.repo_bytes)}
              {formatBytes(host.status.state.repo_bytes)} in repo
            {/if}
            {#if Number.isFinite(host.status.state?.snapshots)}
              · {host.status.state.snapshots} snapshots
            {/if}
          </div>
          <div class="foot">
            next run {host.status.next_run?.display ?? "unknown"}
          </div>
        {/if}
        <div class="links">
          <a href="/host/{host.id}">Open {host.label ?? host.id}</a>
          <a href="/host/{host.id}/tile">Tile</a>
        </div>
      </div>
    {/each}
  </div>
{/if}

<style>
  .host-card.overdue {
    border-color: color-mix(in srgb, var(--stale) 55%, var(--line));
  }
  .links {
    display: flex;
    gap: 12px;
    margin-top: 12px;
    font-size: 13px;
  }
  .links a {
    color: var(--suspended);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
</style>
