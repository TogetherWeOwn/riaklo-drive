<script lang="ts">
  import RequestReference from '#lib/RequestReference.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
</script>

<svelte:head>
  <title>{data.canExport ? 'Trash and export' : 'Trash'}{data.appName ? ' · ' + data.appName : ''}</title>
</svelte:head>

<main class="files">
  <nav aria-label="Workspace"><a href="/">My files</a></nav>
  <h1>{data.canExport ? 'Trash and export' : 'Trash'}</h1>
  <form method="POST" action="/?/signOut" aria-label="Session">
    <button type="submit" class="plain">Sign out</button>
  </form>
  {#if form?.requestId}
    <p class="notice error" role="alert">{form.message} <small><RequestReference requestId={form.requestId} /></small></p>
  {:else if form?.message}
    <p class="notice" role="status">{form.message}</p>
  {/if}

  {#if data.readOnly}
    <p class="notice">This workspace is read-only. Export remains available within your download window.</p>
  {/if}

  {#if data.closure}
    <p>
      {#if data.expired}
        The download window for this workspace has ended.
      {:else}
        This workspace is closed. Export your files before
        <time datetime={new Date(data.closure.deleteAfter).toISOString()}>{date.format(data.closure.deleteAfter)} UTC</time>.
      {/if}
    </p>
  {/if}

  {#if data.trash}
    <section aria-labelledby="trash-heading">
      <h2 id="trash-heading">Trash</h2>
      <p>Trashed items are permanently deleted after 30 days. Closing the workspace keeps the remaining items available for export until the download window ends.</p>
      {#each data.trash.entries as item (item.id)}
        <div class="transfer">
          <strong>{item.name}</strong>
          <p>Deletion date
            <time datetime={new Date(item.deleteAfter).toISOString()}>{date.format(item.deleteAfter)} UTC</time>.
          </p>
          {#if !data.closure && !data.readOnly}
            <form method="POST" action="?/restore" aria-label={'Restore ' + item.name}>
              <input type="hidden" name="id" value={item.id} />
              <button type="submit" class="secondary">Restore</button>
            </form>
          {/if}
        </div>
      {:else}
        <p>Trash is empty.</p>
      {/each}
      {#if data.trash.next}<a href={'?after=' + data.trash.next}>More trashed items</a>{/if}
    </section>
    {#if data.canExport}
      <section aria-labelledby="export-heading">
        <h2 id="export-heading">Export files</h2>
        <p>The JSON manifest lists folders and files, including Trash, with download links that are valid for up to 15 minutes. Follow each manifest’s next link while signed in to retrieve the remaining pages.</p>
        <a href="/api/export" data-sveltekit-reload>Download export manifest</a>
        <a href="/support/export">How to export your files</a>
      </section>
    {/if}
  {/if}

  {#if !data.closure && !data.readOnly && data.coreCloseUrl}
    <p><a href={data.coreCloseUrl}>Close your account</a></p>
  {:else if !data.closure && !data.readOnly}
    <section aria-labelledby="close-heading">
      <h2 id="close-heading">Close workspace</h2>
      <p>Closing is permanent and ends editing and uploads. You have 30 days to export your files before they are permanently deleted.</p>
      <form method="POST" action="?/close" aria-labelledby="close-heading">
        <label><input type="checkbox" name="confirm" value="close" required /> I want to close this workspace.</label>
        <button type="submit" class="danger">Close workspace</button>
      </form>
    </section>
  {/if}
</main>
