<script>
  import HostsOverview from "$lib/components/HostsOverview.svelte";
  import StatusDashboard from "$lib/components/StatusDashboard.svelte";

  let { data } = $props();
</script>

{#if data.hosts}
  <HostsOverview {data} />
{:else}
  <StatusDashboard {data} />
{/if}
