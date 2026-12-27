<script>
  import { page } from "$app/state";

  let { children } = $props();

  const host = $derived(page.params.host);
  const links = $derived([
    { href: `/host/${host}`, label: "Status" },
    { href: `/host/${host}/repo`, label: "Restic repo" },
    { href: `/host/${host}/contents`, label: "Staging contents" },
    { href: `/host/${host}/coverage`, label: "Snapshot coverage" },
    { href: `/host/${host}/snapshots`, label: "NAS snapshots" },
  ]);
</script>

<div class="host-nav">
  <a href="/">← All hosts</a>
  {#each links as link (link.href)}
    <a
      href={link.href}
      class:active={page.url.pathname === link.href}
      aria-current={page.url.pathname === link.href ? "page" : undefined}
    >
      {link.label}
    </a>
  {/each}
  <a href={`/host/${host}/tile`}>Tile</a>
</div>

{@render children()}

<style>
  .host-nav {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
    margin-bottom: 18px;
    font-size: 13px;
  }
  .host-nav a {
    padding: 5px 10px;
    border-radius: 999px;
    color: var(--muted);
  }
  .host-nav a:hover,
  .host-nav a.active {
    background: var(--panel-2);
    color: var(--text);
  }
</style>
