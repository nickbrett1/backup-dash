<script>
  import { formatBytes } from "$lib/status.js";

  let { data } = $props();
  const coverage = $derived(data.coverage);
  const value = $derived(coverage?.value ?? null);
  const rows = $derived(value?.rows ?? []);
  const warnings = $derived(value?.warnings ?? []);

  const STATUS_LABEL = {
    included: "included",
    excluded: "excluded",
    "excluded-present": "excluded — but present",
    absent: "absent",
    error: "unreadable",
  };

  function warningText(warning) {
    if (warning.kind === "excluded-but-present")
      return `${warning.path} is named in exclude.txt but appears in the snapshot. The exclusion is not taking effect.`;
    if (warning.kind === "absent-unexplained")
      return `${warning.path} is not excluded, but the snapshot does not contain it. A separate filesystem (for example a mount under /srv) would vanish this way if the job ever passed --one-file-system.`;
    if (warning.kind === "unreadable")
      return `${warning.path} could not be listed: ${warning.detail}. Its row is incomplete, not empty.`;
    if (warning.kind === "exclude-unreadable")
      return `exclude.txt could not be read${warning.path ? ` at ${warning.path}` : ""}. The cross-check is disabled: "included" below means only "it is in the snapshot".`;
    return `${warning.path ?? "coverage"}: ${warning.kind}`;
  }
</script>

<svelte:head><title>backup-dash — snapshot coverage</title></svelte:head>

<h1>Snapshot coverage</h1>
<p class="sub">
  What is <em>actually in the snapshot</em>, measured by
  <code class="mono">restic ls --recursive</code> against
  {#if value?.snapshot}
    snapshot <code class="mono"
      >{value.snapshot.short_id ?? value.snapshot.id}</code
    >{value.snapshot.time ? ` of ${value.snapshot.time}` : ""}.
  {:else}
    the latest snapshot.
  {/if}
  Each top-level path under <code class="mono">{value?.root ?? "/srv"}</code> is aggregated
  from that listing.
</p>
<p class="sub">
  <strong
    >A different measurement from <a href="/contents">Staging contents</a
    >.</strong
  >
  The container and dump counts on that page come from the pipeline's state file and
  the staging tree on disk; they describe what the pipeline <em>collected</em>.
  This page describes what restic <em>stored</em>. The two can disagree without
  either being wrong — an excluded path is excluded here, not missing, and an
  included path that is absent here was never in the snapshot.
</p>

<div class="grid">
  <div class="card" class:degraded={coverage?.degraded}>
    <h2>In the snapshot</h2>
    <div class="value">
      {formatBytes(value?.totals.bytes) ?? "—"}
    </div>
    <div class="foot">
      {#if coverage?.degraded}
        <span class="degraded-tag">degraded</span> · {coverage.error}
      {:else}
        {value?.totals.items ?? 0} files · restic ls, as of {coverage?.asOf ??
          "—"}
      {/if}
    </div>
  </div>
  <div class="card">
    <h2>Excluded</h2>
    <div class="value">{value?.exclude.patterns.length ?? 0}</div>
    <div class="foot">
      {#if value && !value.exclude.ok}
        <span class="degraded-tag">exclude.txt unreadable</span>
      {:else}
        entries in <code class="mono">exclude.txt</code> — listed below, never counted
        as missing
      {/if}
    </div>
  </div>
</div>

{#if warnings.length}
  <div class="card warn" style="margin-bottom:14px">
    <h2>Cross-check warnings</h2>
    <ul class="warnings">
      {#each warnings as warning, index (index)}
        <li>{warningText(warning)}</li>
      {/each}
    </ul>
  </div>
{/if}

<div class="card" style="margin-bottom:14px">
  <h2>Top-level paths</h2>
  {#if rows.length === 0}
    <p class="empty">
      No rows yet — the snapshot has not been measured, or restic could not be
      reached.
    </p>
  {:else}
    <table>
      <thead>
        <tr>
          <th>Path</th><th>Status</th><th class="num">Items</th><th class="num"
            >Bytes</th
          >
        </tr>
      </thead>
      <tbody>
        {#each rows as row (row.path)}
          <tr>
            <td class="mono">
              {row.path}
              {#if row.children.length > 0 && row.children.length <= 8}
                <ul class="children">
                  {#each row.children as child (child.path)}
                    <li>
                      <span class="mono"
                        >{child.path.slice(row.path.length + 1)}</span
                      >
                      <span class="muted"
                        >{child.items} files · {formatBytes(child.bytes)}</span
                      >
                    </li>
                  {/each}
                </ul>
              {/if}
            </td>
            <td>
              <span class="tag {row.status}"
                >{STATUS_LABEL[row.status] ?? row.status}</span
              >
              {#if row.error}
                <div class="muted">{row.error}</div>
              {/if}
            </td>
            <td class="num">{row.items ?? "—"}</td>
            <td class="num">{formatBytes(row.bytes) ?? "—"}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>

<p class="sub">
  An <span class="tag excluded">excluded</span> row is a decision recorded in
  <code class="mono">exclude.txt</code>, not a gap in this report. A row in
  <span class="tag absent">absent</span> is a path the snapshot was expected to contain
  and does not.
</p>
