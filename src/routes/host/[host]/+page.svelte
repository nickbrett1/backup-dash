<script>
  import StatusDashboard from "$lib/components/StatusDashboard.svelte";

  let { data } = $props();
</script>

<StatusDashboard {data} />
