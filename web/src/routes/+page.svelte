<script lang="ts">
  import { enhance } from '$app/forms';
  import { navigating, page } from '$app/state';
  import type { SubmitFunction } from '@sveltejs/kit';
  import { tick } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import type { Entry, UploadInput } from '$lib/drive';
  import { cancelUpload, uploadFile, UploadError, type UploadAttempt } from '$lib/upload';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let dialog = $state<HTMLDialogElement>();
  let resume = $state<Pick<UploadInput, 'id' | 'name' | 'size'>>();
  let uploadInput = $state<HTMLInputElement>();
  let heading = $state<HTMLHeadingElement>();
  let operation = $state<'folder' | 'rename' | 'delete'>('folder');
  let selected = $state<Entry>();
  let submitting = $state(false);
  let attempt = $state.raw<UploadAttempt>();
  let transfer = $state<'idle' | 'uploading' | 'failed'>('idle');
  let sent = $state(0);
  let status = $state('');
  let canRetry = $state(false);
  let handledDialogErrorId = $state<string>();
  let dialogError = $state<{ message: string; requestId: string }>();
  let uploadProblem = $state<{ message: string; requestId: string; local: boolean }>();
  const listing = $derived(data.workspace?.listing);
  const transfers = $derived(data.workspace?.mode === 'transfers' ? data.workspace.listing : null);
  const library = $derived(data.workspace?.mode === 'library' ? data.workspace : null);
  const uploads = $derived(transfers ?? library?.uploads);
  const remaining = $derived(library?.quota
    ? Math.max(0, library.quota.limit - library.quota.used - library.quota.reserved) : null);
  const moving = $derived(library?.moving);
  const folder = $derived(listing?.path.at(-1)?.id ?? null);
  const title = $derived(listing?.path.at(-1)?.name ?? 'My files');
  function folderUrl(id: string | null, moveId: string | null | undefined = moving?.id, page?: { key: 'before' | 'after'; value: string }) {
    const params = new URLSearchParams();
    if (id) params.set('folder', id);
    if (moveId) params.set('move', moveId);
    if (page) params.set(page.key, page.value);
    return params.size ? `/?${params}` : '/';
  }
  function actionUrl(action: string) {
    const search = new URLSearchParams();
    for (const key of ['folder', 'move', 'before', 'after']) {
      const value = page.url.searchParams.get(key);
      if (value) search.set(key, value);
    }
    return `?/${action}${search.size ? '&' + search : ''}`;
  }
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });

  function bytes(size: number, base = 1024) {
    if (size < base) return `${size} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = size / base;
    let unit = 0;
    while (value >= base && unit < units.length - 1) {
      value /= base;
      unit++;
    }
    return `${new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(value)} ${units[unit]}`;
  }

  async function show(next: typeof operation, entry?: Entry) {
    operation = next;
    dialogError = undefined;
    selected = entry;
    await tick();
    dialog?.showModal();
  }

  const submitEdit: SubmitFunction = () => {
    submitting = true;
    return async ({ result, update }) => {
      try {
        if (result.type === 'failure' && typeof result.data?.message === 'string' && typeof result.data.requestId === 'string') {
          handledDialogErrorId = result.data.requestId;
          dialogError = { message: result.data.message, requestId: result.data.requestId };
        }
        await update({ reset: false });
        if (result.type === 'success' || result.type === 'redirect') dialog?.close();
      } finally {
        submitting = false;
      }
    };
  };

  function showUploadError(error: unknown) {
    const response = error instanceof UploadError ? error : null;
    uploadProblem = {
      message: response?.message ?? 'The connection was interrupted. Try again.',
      requestId: response?.requestId ?? crypto.randomUUID(),
      local: !response?.requestId
    };
  }

  async function sendUpload() {
    if (!attempt) return;
    transfer = 'uploading';
    status = '';
    uploadProblem = undefined;
    try {
      let refreshReservation = !!library?.quota && !attempt.ticket;
      const file = await uploadFile(attempt, (count) => {
        sent = count;
        if (refreshReservation) {
          refreshReservation = false;
          void invalidateAll().catch(() => {});
        }
      });
      attempt = undefined;
      transfer = 'idle';
      status = `Uploaded ${file.name}.`;
      await invalidateAll();
    } catch (error) {
      const response = error instanceof UploadError ? error : null;
      canRetry = !response || response.status >= 500 || response.problem === 'incomplete';
      if (response?.problem === 'partMismatch') {
        attempt = undefined;
        await invalidateAll();
      }
      if (response?.status === 401 || (!canRetry && !attempt?.ticket)) attempt = undefined;
      transfer = attempt ? 'failed' : 'idle';
      showUploadError(error);
      if (library?.quota) await invalidateAll().catch(() => {});
    }
  }

  function chooseFile(pending?: typeof resume) {
    resume = pending;
    uploadInput?.click();
  }

  async function pick(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const pending = resume;
    resume = undefined;
    if (!file || attempt || !uploads) return;
    if (pending && (pending.name !== file.name.trim().normalize('NFC') || pending.size !== file.size)) {
      uploadProblem = { message: 'Choose the original file to resume this upload.', requestId: crypto.randomUUID(), local: true };
      return;
    }
    if (file.size > uploads.maxUploadBytes) {
      uploadProblem = { message: `The maximum upload size is ${bytes(uploads.maxUploadBytes)}.`, requestId: crypto.randomUUID(), local: true };
      return;
    }
    const quota = transfers?.quota;
    if (quota && file.size > quota.limit - quota.used - quota.reserved) {
      uploadProblem = { message: 'There is insufficient space in your storage quota.', requestId: crypto.randomUUID(), local: true };
      return;
    }
    attempt = { file, parent: folder, id: pending?.id ?? crypto.randomUUID(), sent: 0 };
    sent = 0;
    await sendUpload();
  }

  async function discardUpload() {
    if (!attempt) return;
    transfer = 'uploading';
    try {
      await cancelUpload(attempt);
      attempt = undefined;
      uploadProblem = undefined;
      transfer = 'idle';
      status = 'Upload canceled.';
      await invalidateAll();
    } catch (error) {
      if (error instanceof UploadError && error.status < 500) attempt = undefined;
      transfer = attempt ? 'failed' : 'idle';
      showUploadError(error);
    }
  }
</script>

<svelte:head>
  <title>{data.appName ? `${listing ? title + ' · ' : ''}${data.appName}` : title}</title>
</svelte:head>

{#if data.workspace && listing}
  <div class="workspace">
    <aside class="sidebar">
      <a class="brand" href="/"><span class="brand-mark" aria-hidden="true"></span>{data.appName}</a>
      <nav aria-label="Workspace">
        <a class="sidebar-link" href="/" aria-current={folder ? undefined : 'page'}><span class="folder-icon" aria-hidden="true"></span>My files</a>
        {#if library?.lifecycle}<a class="sidebar-link" href="/data">Trash and export</a>{/if}
      </nav>
      <section class="storage" aria-labelledby="storage-heading">
        <h2 id="storage-heading">Storage</h2>
        {#if transfers}
          <meter aria-labelledby="storage-heading" value={transfers.quota.used + transfers.quota.reserved} max={transfers.quota.limit}></meter>
          <p>{bytes(transfers.quota.used)} of {bytes(transfers.quota.limit)} used</p>
          {#if transfers.quota.reserved}<p>{bytes(transfers.quota.reserved)} reserved</p>{/if}
        {:else if library?.quota && remaining !== null}
          <meter aria-labelledby="storage-heading" value={library.quota.limit - remaining} max={library.quota.limit}></meter>
          <p data-storage-bytes={library.quota.used}>{bytes(library.quota.used, 1000)} used</p>
          <p role="status" data-storage-remaining={remaining}>{bytes(remaining, 1000)} of {bytes(library.quota.limit, 1000)} available</p>
        {:else if library}
          <p data-storage-bytes={library.listing.used}>{bytes(library.listing.used)} used</p>
          {#if library.quotaErrorId}
            <p role="status">Storage availability could not be loaded. Request ID <code>{library.quotaErrorId}</code></p>
          {/if}
        {/if}
      </section>
      <form class="account" method="POST" action="?/signOut" use:enhance>
        <span class="avatar" aria-hidden="true">{data.workspace.member.name[0]}</span>
        <span>{data.workspace.member.name}</span>
        <button class="plain" type="submit">Sign out</button>
      </form>
    </aside>

    <main class="files">
      {#if data.preview}<p class="preview-note">Test workspace · Use synthetic files only</p>{/if}
      {#if listing.path.length}
        <nav class="crumbs" aria-label="Folder path">
          <a href={folderUrl(null)}>My files</a>
          {#each listing.path.slice(0, -1) as ancestor (ancestor.id)}
            <span aria-hidden="true">/</span><a href={folderUrl(ancestor.id)}>{ancestor.name}</a>
          {/each}
        </nav>
      {/if}

      <header class="files-header">
        <div>
          <h1 bind:this={heading} tabindex="-1">{title}</h1>
          {#if transfers}<p>{transfers.entries.length} {transfers.entries.length === 1 ? 'item' : 'items'}</p>{/if}
        </div>
        {#if library?.closure}
          <a href="/data">Export files from this closed workspace</a>
        {:else if !moving}
          <div class="actions">
            <button type="button" class="secondary" onclick={() => show('folder')}>New folder</button>
            {#if uploads}
              <button type="button" class="primary" disabled={!!attempt} onclick={() => chooseFile()}>Upload file</button>
              <input type="file" hidden bind:this={uploadInput} onchange={pick} />
            {/if}
          </div>
        {/if}
      </header>

      {#if moving}
        <form class="transfer" method="POST" action={actionUrl('move')} use:enhance aria-labelledby="move-title">
          <div><strong id="move-title">Move {moving.name}</strong><p>Open a folder or choose this location.</p></div>
          <input type="hidden" name="id" value={moving.id} />
          <input type="hidden" name="folder" value={folder ?? ''} />
          <div class="actions">
            <a class="plain" href={folderUrl(moving.parent, null)}>Cancel</a>
            <button type="submit" class="primary" disabled={navigating.to !== null}>Move here</button>
          </div>
        </form>
      {/if}

      {#if attempt}
        <section class="transfer" aria-label="File upload">
          <div><strong>{attempt.file.name}</strong><p>{bytes(sent)} of {bytes(attempt.file.size)}</p></div>
          {#if transfer === 'uploading'}
            <progress aria-label={'Uploading ' + attempt.file.name} max={Math.max(attempt.file.size, 1)} value={sent}></progress>
          {:else if transfer === 'failed'}
            <div class="actions">
              <button type="button" class="secondary" onclick={discardUpload}>Discard upload</button>
              {#if canRetry}<button type="button" class="primary" onclick={sendUpload}>Retry upload</button>{/if}
            </div>
          {/if}
        </section>
      {/if}

      {#if uploadProblem}
        <p class="notice error" role="alert">{uploadProblem.message} <small>{uploadProblem.local ? 'Client request ID' : 'Request ID'} <code>{uploadProblem.requestId}</code></small></p>
      {/if}
      {#if status}<p class="notice" role="status">{status}</p>{/if}
      {#if form && form.action !== 'signIn' && !form.requestId}
        <p class="notice" role="status">{form.message}</p>
      {:else if form?.requestId && form.requestId !== handledDialogErrorId}
        <p class="notice error" role="alert">{form.message} <small>Request ID <code>{form.requestId}</code></small></p>
      {/if}
      {#each (library?.closure ? [] : uploads?.pendingUploads ?? []).filter((pending) => pending.id !== attempt?.id) as pending (pending.id)}
        <form class="transfer pending" method="POST" action={actionUrl('discard')} use:enhance>
          <div><strong>{pending.name}</strong><p>Upload pending · {bytes(pending.size)} reserved</p></div>
          <input type="hidden" name="id" value={pending.id} />
          <div class="actions">
            {#if library?.uploads}
              <button type="button" class="primary" disabled={!!attempt} aria-label={'Resume upload ' + pending.name} onclick={() => chooseFile(pending)}>Resume upload</button>
            {/if}
            <button type="submit" class="secondary" aria-label={'Discard upload ' + pending.name}>Discard upload</button>
          </div>
        </form>
      {/each}

      {#if listing.entries.length}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users can scroll the table) -->
        <div class="table-wrap" aria-label="Files and folders" role="region" tabindex="0">
          <table>
            <thead><tr><th scope="col">Name</th><th scope="col">Modified</th><th scope="col">Size</th>{#if !moving}<th scope="col">Actions</th>{/if}</tr></thead>
            <tbody>
              {#each listing.entries as entry (entry.id)}
                <tr>
                  <th scope="row">
                    <div class="entry-name">
                      <span class:folder-icon={entry.kind === 'folder'} class:file-icon={entry.kind === 'file'} aria-hidden="true"></span>
                      {#if entry.kind === 'folder' && entry.id !== moving?.id}<a href={folderUrl(entry.id)}>{entry.name}</a>{:else}<span>{entry.name}</span>{/if}
                    </div>
                  </th>
                  <td><time datetime={new Date(entry.modifiedAt).toISOString()}>{date.format(entry.modifiedAt)}</time></td>
                  <td>{entry.kind === 'file' ? bytes(entry.size) : '—'}</td>
                  {#if !moving}<td>
                    <div class="row-actions">
                      {#if entry.kind === 'file' && (transfers || (library?.uploads && entry.stored))}
                        <a class="plain" aria-label={'Download ' + entry.name} href={'/api/download/' + entry.id} data-sveltekit-reload>Download</a>
                      {/if}
                      {#if !library?.closure}
                        <button type="button" class="plain" aria-label={'Rename ' + entry.name} onclick={() => show('rename', entry)}>Rename</button>
                      {/if}
                      {#if transfers}
                        <button type="button" class="plain" aria-label={'Delete ' + entry.name} onclick={() => show('delete', entry)}>Delete</button>
                      {:else if !library?.closure}
                        <a class="plain" aria-label={'Move ' + entry.name} href={folderUrl(folder, entry.id)}>Move</a>
                        {#if library?.lifecycle}
                          <form method="POST" action={actionUrl('trash')} use:enhance aria-label={'Move ' + entry.name + ' to Trash'}>
                            <input type="hidden" name="id" value={entry.id} />
                            <button type="submit" class="plain">Move to Trash</button>
                          </form>
                        {/if}
                      {/if}
                    </div>
                  </td>{/if}
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {:else}
        <div class="empty">
          <span class="folder-icon" aria-hidden="true"></span>
          <h2>
            {#if library && (library.listing.previous || library.listing.next)}
              No items on this page
            {:else if moving}
              No subfolders
            {:else}
              {uploads?.pendingUploads.length ? 'No completed files' : 'This folder is empty'}
            {/if}
          </h2>
          {#if !moving}<p>{uploads ? 'Upload a file or create a folder here.' : 'Create a folder here.'}</p>{/if}
        </div>
      {/if}
      {#if library && (library.listing.previous || library.listing.next)}
        <nav class="crumbs" aria-label="File pages">
          {#if library.listing.previous}<a href={folderUrl(folder, moving?.id, { key: 'before', value: library.listing.previous })}>Previous page</a>{/if}
          {#if library.listing.next}<a href={folderUrl(folder, moving?.id, { key: 'after', value: library.listing.next })}>Next page</a>{/if}
        </nav>
      {/if}
    </main>
  </div>

  <dialog bind:this={dialog} aria-labelledby="edit-title" onclose={() => {
    // Deleting a row also removes the invoker the browser would focus.
    if (document.activeElement === document.body) heading?.focus();
  }}>
    <form method="POST" action={actionUrl(operation)} use:enhance={submitEdit} aria-labelledby="edit-title">
      <h2 id="edit-title">{operation === 'folder' ? 'New folder' : operation === 'rename' ? 'Rename item' : 'Delete item'}</h2>
      <input type="hidden" name="id" value={selected?.id ?? ''} />
      <input type="hidden" name="folder" value={folder ?? ''} />
      {#if operation === 'delete'}
        <p>Permanently delete <strong>{selected?.name}</strong>?</p>
      {:else}
        {#key selected?.id ?? 'new'}
          <label for="item-name">Name</label>
          <!-- svelte-ignore a11y_autofocus (focus the first field when the modal opens) -->
          <input autofocus id="item-name" name="name" value={selected?.name ?? ''} maxlength="120" required />
        {/key}
      {/if}
      {#if dialogError}
        <p class="notice error" role="alert">{dialogError.message} <small>Request ID <code>{dialogError.requestId}</code></small></p>
      {/if}
      <div class="actions dialog-actions">
        <!-- svelte-ignore a11y_autofocus (default to the safe action in a destructive modal) -->
        <button type="button" autofocus={operation === 'delete'} class="secondary" disabled={submitting} onclick={() => dialog?.close()}>Cancel</button>
        <button type="submit" class:primary={operation !== 'delete'} class:danger={operation === 'delete'} disabled={submitting}>
          {operation === 'folder' ? 'Create folder' : operation === 'rename' ? 'Save name' : 'Delete item'}
        </button>
      </div>
    </form>
  </dialog>
{:else}
  <main class="welcome">
    <section class="sign-in" aria-labelledby="sign-in-title">
      <span class="brand-mark" aria-hidden="true"></span>
      <h1 id="sign-in-title">{data.appName || 'Files'}</h1>
      {#if data.preview}<p>Enter your preview key to open a workspace with synthetic files.</p>{:else}<p>Sign in with your account to access your files.</p>{/if}
      <form method="POST" action="?/signIn" use:enhance aria-labelledby="sign-in-title">
        {#if data.preview}
          <label for="preview-key">Preview key</label>
          <input id="preview-key" type="password" name="previewKey" required maxlength="128" />
        {/if}
        {#if form?.requestId}
          <p class="notice error" role="alert">{form.message} <small>Request ID <code>{form.requestId}</code></small></p>
        {/if}
        <button type="submit" class="primary">{data.preview ? 'Open preview' : 'Sign in'}</button>
      </form>
    </section>
  </main>
{/if}
