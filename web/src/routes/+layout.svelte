<script lang="ts">
  import { page } from '$app/state';
  import Shell from 'suite-web-shell/Shell.svelte';
  import SupportLinks from '#lib/SupportLinks.svelte';
  import { setFolderHistory } from '#lib/folder-history.ts';
  import '../app.css';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();
  // Register before the router starts, even when My files mounts again after another page.
  const folderHistory = setFolderHistory({});
</script>

<svelte:window onpopstate={(event) => folderHistory.guard?.(event)} />

{#snippet footer()}<SupportLinks />{/snippet}

{#if page.error || page.route.id?.startsWith('/support')}
  <Shell appName={data?.appName ?? ''} {footer}>{@render children()}</Shell>
{:else}
  {@render children()}
  <footer class="workspace-footer">{@render footer()}</footer>
{/if}

<style>
  .workspace-footer {
    padding: var(--suite-space-2) var(--suite-space-3);
    border-block-start: 1px solid var(--line);
  }
</style>
