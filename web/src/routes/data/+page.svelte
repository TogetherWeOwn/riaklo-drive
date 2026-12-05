<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import RequestReference from '#lib/RequestReference.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let trashHeading = $state<HTMLHeadingElement>();
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

  const restore: SubmitFunction = ({ submitter }) => async ({ result, update }) => {
    const hadFocus = document.activeElement === submitter;
    await update();
    if (result.type === 'success' && hadFocus && !submitter?.isConnected && document.activeElement === document.body) {
      trashHeading?.focus();
    }
  };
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
  <div role="alert">
    {#if form?.requestId}
      <p class="notice error">{form.message} <small><RequestReference requestId={form.requestId} /></small></p>
    {/if}
  </div>
  <div role="status">
    {#if form?.message && !form.requestId}<p class="notice">{form.message}</p>{/if}
  </div>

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
    <section class="data-section" aria-labelledby="trash-heading">
      <h2 id="trash-heading" bind:this={trashHeading} tabindex="-1">Trash</h2>
      <p>Trashed items are permanently deleted after 30 days. Closing the workspace keeps the remaining items available for export until the download window ends.</p>
      {#if data.trash.entries.length}
        <ul class="trash-list" role="list">
          {#each data.trash.entries as item (item.id)}
            <li class="transfer">
              <strong>{item.name}</strong>
              <p>Deletion date
                <time datetime={new Date(item.deleteAfter).toISOString()}>{date.format(item.deleteAfter)} UTC</time>.
              </p>
              {#if !data.closure && !data.readOnly}
                <form method="POST" action="?/restore" use:enhance={restore}>
                  <input type="hidden" name="id" value={item.id} />
                  <button type="submit" class="secondary" aria-label={'Restore ' + item.name}>Restore</button>
                </form>
              {/if}
            </li>
          {/each}
        </ul>
      {:else}
        <p>Trash is empty.</p>
      {/if}
      {#if data.trash.next}<a href={'?after=' + data.trash.next}>More trashed items</a>{/if}
    </section>
    {#if data.canExport}
      <section class="data-section" aria-labelledby="export-heading">
        <h2 id="export-heading">Export files</h2>
        <p>The JSON manifest lists folders and files, including Trash, with download links that are valid for up to 15 minutes. Follow each manifest’s next link while signed in to retrieve the remaining pages.</p>
        <div class="actions data-actions">
          <a class="secondary" href="/api/export" data-sveltekit-reload>Download export manifest</a>
          <a class="plain" href="/support/export">How to export your files</a>
        </div>
      </section>
    {/if}
  {/if}

  {#if !data.closure && !data.readOnly && data.coreCloseUrl}
    <p><a href={data.coreCloseUrl}>Close your account</a></p>
  {:else if !data.closure && !data.readOnly}
    <section class="data-section" aria-labelledby="close-heading">
      <h2 id="close-heading">Close workspace</h2>
      <p>Closing is permanent and ends editing and uploads. You have 30 days to export your files before they are permanently deleted.</p>
      <form method="POST" action="?/close" aria-labelledby="close-heading">
        <label class="close-confirm"><input type="checkbox" name="confirm" value="close" required /> I want to close this workspace.</label>
        <button type="submit" class="danger">Close workspace</button>
      </form>
    </section>
  {/if}
</main>
