<script>
  import { formatBytes } from "$lib/status.js";

  let { data } = $props();
  const coverage = $derived(data.coverage);
  const datasets = $derived(coverage?.value?.datasets ?? []);
</script>

<svelte:head><title>backup-dash — datasets in the snapshot</title></svelte:head>

<h1>Datasets</h1>
<p class="sub">
  Top-level directories under <code class="mono">/srv/datasets</code> in the latest
  snapshot.
</p>

{#if coverage?.degraded}
  <p class="muted">
    <span class="degraded-tag">degraded</span> · {coverage.error}
  </p>
{/if}

<table>
  <thead>
    <tr><th>Dataset</th><th class="num">Size</th></tr>
  </thead>
  <tbody>
    {#each datasets as dataset (dataset.path)}
      <tr>
        <td class="mono">{dataset.name}</td>
        <td class="num">{formatBytes(dataset.bytes) ?? "—"}</td>
      </tr>
    {:else}
      <tr><td colspan="2" class="empty">No datasets in this snapshot.</td></tr>
    {/each}
  </tbody>
</table>
