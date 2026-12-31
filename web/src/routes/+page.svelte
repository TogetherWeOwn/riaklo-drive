<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { navigating, page } from '$app/state';
  import { onDestroy, tick } from 'svelte';
  import { getFolderHistory } from '#lib/folder-history.ts';
  import { afterNavigate, beforeNavigate, goto, invalidateAll, preloadData } from '$app/navigation';
  import type { Entry, Quota, UploadInput } from '#lib/drive.ts';
  import { cancelUpload, uploadFile, UploadError, type UploadAttempt, type UploadStep } from '#lib/upload.ts';
  import { lostReply, refreshIfReachable } from '#lib/lost-reply.ts';
  import RequestReference from '#lib/RequestReference.svelte';
  import { bytes } from '#lib/format.ts';
  import { canView, viewPath } from '#lib/view-names.ts';
  import type { PageProps } from './$types';

  type FileStep = UploadStep | 'refresh';

  let { data, form }: PageProps = $props();
  let dialog = $state<HTMLDialogElement>();
  let resume = $state<Pick<UploadInput, 'id' | 'name' | 'size'>>();
  let uploadInput = $state<HTMLInputElement>();
  let heading = $state<HTMLHeadingElement>();
  let operation = $state<'folder' | 'rename' | 'delete'>('folder');
  let selected = $state<Entry>();
  let submitting = $state(false);
  let signingIn = $state(false);
  let previewKey = $state<HTMLInputElement>();
  let inviteCode = $state<HTMLInputElement>();
  let signInError = $state<{ requestId: string; local: boolean }>();
  let attempt = $state.raw<UploadAttempt>();
  let transfer = $state<'idle' | 'uploading' | 'retrying' | 'discarding' | 'failed'>('idle');
  let sent = $state(0);
  let status = $state('');
  let uploadStatus = $state('');
  let uploadButton = $state<HTMLButtonElement>();
  let canRetry = $state(false);
  let handledDialogErrorId = $state<string>();
  let dialogError = $state<{ message: string; requestId: string; local?: boolean }>();
  let changeError = $state<ReturnType<typeof lostReply>>();
  let folderOffline = $state(false);
  let uploadProblem = $state<{ message: string; requestId: string; local: boolean; retryFiles: boolean }>();
  const sending = $derived(transfer === 'uploading' || transfer === 'retrying');
  const listing = $derived(data.workspace?.listing);
  const transfers = $derived(data.workspace?.mode === 'transfers' ? data.workspace.listing : null);
  const library = $derived(data.workspace?.mode === 'library' ? data.workspace : null);
  const uploads = $derived(transfers ?? library?.uploads);
  let pendingUploads = $derived(uploads?.pendingUploads ?? []);
  let startQuota = $state.raw<Quota>();
  // A start reply and a page refresh can arrive in either order. Show the one the database read last.
  const quota = $derived(library?.quota && startQuota && startQuota.readAt > library.quota.readAt ? startQuota : library?.quota);
  const remaining = $derived(quota ? Math.max(0, quota.limit - quota.used - quota.reserved) : null);
  const moving = $derived(library?.moving);
  const writable = $derived(!data.readOnly && !library?.closure);
  const folder = $derived(listing?.path.at(-1)?.id ?? null);
  const title = $derived(listing?.path.at(-1)?.name ?? 'My files');
  const firstUpload = $derived(!!uploads && writable && !folder && !moving && !listing?.entries.length &&
    !pendingUploads.some((pending) => pending.id !== attempt?.id) &&
    !library?.listing.previous && !library?.listing.next);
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

  async function show(next: typeof operation, entry?: Entry) {
    operation = next;
    dialogError = undefined;
    selected = entry;
    await tick();
    dialog?.showModal();
  }

  const keepUpload = $derived(!!attempt && (sending || canRetry));
  function offlineUpload() {
    return keepUpload && !navigator.onLine;
  }

  // A reply can arrive after another file was selected. Apply it in place until the listing can refresh.
  let refreshPending = false;
  function offlineOptions(type: 'success' | 'failure' | 'redirect') {
    if (!offlineUpload()) return;
    if (type !== 'failure') refreshPending = true;
    return { refreshAll: false, navigate: false };
  }

  async function reconnect() {
    folderOffline = false;
    if (!refreshPending) return;
    // Going online doesn't guarantee a working connection. A failed invalidation
    // would replace this page, so apply only a successful read of the same listing.
    const current = data;
    const url = new URL(page.url.href);
    url.searchParams.set('refresh', crypto.randomUUID());
    const result = await preloadData(url.href);
    if (result.type === 'loaded' && result.data.workspace && data === current) {
      data = result.data as PageProps['data'];
      refreshPending = false;
    }
  }

  const submitEdit: SubmitFunction = () => {
    submitting = true;
    return async ({ result, update }) => {
      try {
        if (result.type === 'error') {
          dialogError = lostReply(result.error);
          await refreshIfReachable();
          return;
        }
        if (result.type === 'failure' && typeof result.data?.message === 'string' && typeof result.data.requestId === 'string') {
          handledDialogErrorId = result.data.requestId;
          dialogError = { message: result.data.message, requestId: result.data.requestId };
        }
        const options = offlineOptions(result.type);
        // SvelteKit follows redirects even with navigate: false.
        if (!options || result.type !== 'redirect') await update({ reset: false, ...options });
        if (result.type === 'success' || result.type === 'redirect') {
          changeError = undefined;
          dialog?.close();
        }
      } finally {
        submitting = false;
      }
    };
  };

  const submitChange: SubmitFunction = ({ submitter, formData }) => {
    changeError = undefined;
    return async ({ result, update }) => {
      const hadFocus = document.activeElement === submitter;
      if (result.type === 'error') {
        changeError = lostReply(result.error);
        await refreshIfReachable();
      } else {
        const options = offlineOptions(result.type);
        if (options && result.type === 'success' && result.data?.action === 'discard') {
          pendingUploads = pendingUploads.filter((pending) => pending.id !== formData.get('id'));
        }
        if (!options || result.type !== 'redirect') await update(options);
      }
      if ((result.type === 'success' || result.type === 'error') && hadFocus && !submitter?.isConnected && document.activeElement === document.body) {
        heading?.focus();
      }
    };
  };

  let pendingFolder: URL | undefined;
  onDestroy(() => { pendingFolder = undefined; });
  afterNavigate(() => {
    pendingFolder = undefined;
    changeError = undefined;
    folderOffline = false;
  });

  // SvelteKit skips beforeNavigate during an earlier navigation.
  function guardFolder(event: MouseEvent) {
    if (!navigating.to || !offlineUpload() || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element && event.target.closest('a');
    if (link && link.origin === location.origin && link.pathname === '/' && !link.hash && !link.target) {
      folderOffline = true;
      event.preventDefault();
    }
  }

  function leaveUpload() {
    return confirm(sending
      ? `${attempt?.file.name} is still uploading. If you leave this page, Drive cannot tell you if the upload fails. Leave this page?`
      : `If you leave this page, you will need to select ${attempt?.file.name} again to retry the upload. Leave this page?`);
  }

  // Back and Forward have already moved by popstate. Restore the exact entry before
  // the router can start an offline load, and let the return trip pass through.
  const folderHistory = getFolderHistory();
  $effect(() => {
    if (!navigating.to) return;
    pendingFolder = undefined;
    if (!keepUpload) return;
    const entry = window.navigation?.currentEntry;
    // Without the Navigation API, use the same signed delta as SvelteKit's popstate handler.
    const index = history.state?.['sveltekit:metadata']?.historyIndex;
    folderHistory.guard = (event) => {
      const delta = index - event.state?.['sveltekit:metadata']?.historyIndex;
      if (entry ? navigation.currentEntry?.key === entry.key : !delta) return;
      if (offlineUpload()) folderOffline = true;
      else if (location.pathname === '/' || leaveUpload()) return;
      event.stopImmediatePropagation();
      if (entry) navigation.traverseTo(entry.key);
      else history.go(delta);
    };
    return () => { delete folderHistory.guard; };
  });

  // A failed navigation can reload the document, losing the File. Preload first so
  // a dropped reply stays on this page and a successful one is reused by goto.
  async function openFolder(url: URL) {
    const source = page.url.href;
    pendingFolder = url;
    const result = await preloadData(url.href);
    if (pendingFolder !== url || page.url.href !== source) return;
    // A redirect may leave My files without another beforeNavigate callback.
    if (result.type !== 'loaded' || !result.data.workspace) {
      const requestId = result.type === 'error' ? result.error.requestId : undefined;
      pendingFolder = undefined;
      changeError = {
        message: 'Could not open this folder. Try again.',
        requestId: requestId ?? crypto.randomUUID(),
        local: !requestId
      };
      return;
    }
    await goto(url);
  }

  // An upload shows its progress and errors only on this page. Opening another folder keeps the page.
  beforeNavigate(({ type, to, willUnload, cancel }) => {
    const folderNavigation = !willUnload && to?.route.id === '/';
    // A folder that finished loading after going offline is safe to open.
    const preloaded = type === 'goto' && pendingFolder?.href === to?.url.href;
    if ((folderNavigation || type === 'popstate') && !preloaded && offlineUpload()) {
      folderOffline = true;
      cancel();
      return;
    }
    if (folderNavigation) {
      if (type === 'link' && keepUpload && to.url.href !== page.url.href) {
        cancel();
        void openFolder(to.url);
        return;
      }
    } else if (sending || (keepUpload && type === 'popstate')) {
      // On 'leave' the browser asks with its own words.
      if (type === 'leave' || !leaveUpload()) {
        cancel();
        return;
      }
    }
    // A newer accepted navigation supersedes any outstanding folder reply.
    pendingFolder = undefined;
  });

  const submitSignIn: SubmitFunction = ({ cancel, controller }) => {
    if (signingIn) {
      cancel();
      return;
    }
    signingIn = true;
    signInError = undefined;
    const deadline = window.setTimeout(() => {
      controller.abort();
      signInError = { requestId: crypto.randomUUID(), local: true };
      signingIn = false;
    }, 30_000);
    return async ({ result, update }) => {
      window.clearTimeout(deadline);
      try {
        if (result.type === 'error') {
          const requestId = result.error?.requestId;
          signInError = { requestId: requestId ?? crypto.randomUUID(), local: !requestId };
        } else if (result.type === 'redirect' && new URL(result.location, location.href).origin !== location.origin) {
          location.assign(result.location);
        } else {
          await update({ reset: false });
          if (result.type === 'failure' && result.data?.problem === 'forbidden') previewKey?.focus();
          if (result.type === 'failure' && result.data?.problem === 'inviteInvalid') inviteCode?.focus();
        }
      } catch {
        signInError = { requestId: crypto.randomUUID(), local: true };
      } finally {
        signingIn = false;
      }
    };
  };

  const failedStep: Record<FileStep, string> = {
    prepare: 'Could not start the upload.',
    verify: 'Could not verify the selected file.',
    transfer: 'Could not send file data.',
    finish: 'Could not finish saving the file.',
    discard: 'Could not discard the upload.',
    refresh: 'Could not reopen your files.'
  };

  function showUploadError(error: unknown, fallback: FileStep, recovery = '') {
    const response = error instanceof UploadError ? error : null;
    const step = response?.step ?? fallback;
    const detail = response?.problem === 'expired' ? 'This upload has expired.'
      : step === 'discard' && response?.problem === 'missing' ? 'It already finished or was removed.' : response?.message;
    const message = [failedStep[step], detail, recovery].filter(Boolean).join(' ');
    uploadProblem = {
      message,
      requestId: response?.requestId ?? crypto.randomUUID(),
      local: !response?.requestId,
      retryFiles: step === 'refresh'
    };
  }

  async function sendUpload(invoker?: HTMLElement) {
    const current = attempt;
    if (!current || !writable) return;
    transfer = transfer === 'failed' ? 'retrying' : 'uploading';
    status = '';
    uploadStatus = !current.ticket ? 'Preparing upload.' : current.sent === current.file.size ? 'Saving file.' : 'Sending file data.';
    uploadProblem = undefined;
    try {
      let milestone = Math.floor(current.sent / Math.max(current.file.size, 1) * 4);
      const file = await uploadFile(current, (count) => {
        sent = count;
        const nextMilestone = Math.floor(count / Math.max(current.file.size, 1) * 4);
        if (count === current.file.size) {
          uploadStatus = 'Saving file.';
        } else if (nextMilestone > milestone) {
          milestone = nextMilestone;
          uploadStatus = `${Math.floor(count * 100 / current.file.size)}% uploaded.`;
        } else if (uploadStatus === 'Preparing upload.') {
          uploadStatus = 'Sending file data.';
        }
        startQuota = current.ticket?.quota;
      });
      attempt = undefined;
      transfer = 'idle';
      status = `Uploaded ${file.name}.`;
    } catch (error) {
      const response = error instanceof UploadError ? error : null;
      canRetry = !response || response.status === 0 || response.problem === 'incomplete' ||
        (response.problem === 'quota' && !!current.ticket) ||
        (response.status >= 500 && response.problem !== 'readOnly');
      if (response?.problem === 'incomplete') current.ticket = undefined;
      if (response?.problem === 'partMismatch' || response?.problem === 'readOnly' || response?.problem === 'expired' ||
          response?.problem === 'missing' || response?.status === 401 || (!canRetry && !current.ticket)) {
        attempt = undefined;
      }
      transfer = attempt ? 'failed' : 'idle';
      let recovery = '';
      if (attempt) {
        recovery = canRetry ? 'Select Retry upload to continue.' : 'Discard this attempt, then select Upload file to try again.';
      } else if (response?.problem === 'quota') {
        recovery = 'Select Upload file to choose a file that fits.';
      } else if (response?.problem !== 'partMismatch' && response?.problem !== 'readOnly' && response?.status !== 401) {
        recovery = 'Select Upload file to try again.';
      }
      showUploadError(error, 'transfer', recovery);
    } finally {
      uploadStatus = '';
    }
    // While the attempt lives, a refresh that fails would replace this page and lose the chosen file with it.
    if (!attempt) {
      await invalidateAll().catch((error: unknown) => {
        if (!uploadProblem) showUploadError(error, 'refresh');
      });
    }
    await focusAfterUpload(invoker);
  }

  async function focusAfterUpload(invoker?: Element | null) {
    await tick();
    if (invoker && !invoker.isConnected && document.activeElement === document.body) {
      (uploadButton ?? heading)?.focus();
    }
  }

  function chooseFile(pending?: typeof resume) {
    if (attempt) return;
    resume = pending;
    uploadInput?.click();
  }

  async function pick(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const pending = resume;
    resume = undefined;
    if (!file || attempt || !uploads || !writable) return;
    if (pending && (pending.name !== file.name.trim().normalize('NFC') || pending.size !== file.size)) {
      showUploadError(new UploadError('verify', 'Choose Resume upload and select the original file.', null, 422), 'verify');
      return;
    }
    if (file.size > uploads.maxUploadBytes) {
      showUploadError(new UploadError('prepare', `Choose a file up to ${bytes(uploads.maxUploadBytes)}.`, null, 413), 'prepare');
      return;
    }
    const quota = transfers?.quota;
    if (quota && file.size > quota.limit - quota.used - quota.reserved) {
      showUploadError(new UploadError('prepare', 'Choose a smaller file that fits in your remaining storage.', null, 409), 'prepare');
      return;
    }
    attempt = { file, parent: folder, id: pending?.id ?? crypto.randomUUID(), sent: 0 };
    sent = 0;
    await sendUpload(uploadButton);
  }

  async function discardUpload() {
    if (!attempt || !writable) return;
    transfer = 'discarding';
    const focused = document.activeElement;
    uploadStatus = 'Discarding upload.';
    try {
      await cancelUpload(attempt);
      attempt = undefined;
      uploadProblem = undefined;
      transfer = 'idle';
      status = 'Upload canceled.';
      await invalidateAll();
    } catch (error) {
      // The upload finished and its reply was lost. The file is saved, so show it.
      const missing = error instanceof UploadError && error.problem === 'missing';
      if (error instanceof UploadError && error.status >= 400 && error.status < 500) attempt = undefined;
      transfer = attempt ? 'failed' : 'idle';
      showUploadError(error, 'discard', attempt ? 'Select Discard upload again.'
        : missing ? 'Check your files.' : 'Reload your files to check for pending uploads.');
      if (missing) await invalidateAll();
    } finally {
      uploadStatus = '';
      await focusAfterUpload(focused);
    }
  }
</script>

<svelte:window onclickcapture={guardFolder} ononline={reconnect} />

<svelte:head>
  <title>{data.appName ? `${listing ? title + ' · ' : ''}${data.appName}` : title}</title>
</svelte:head>

{#snippet uploadNotice()}
  <div role="alert">
    {#if uploadProblem}
      <p class="notice error">{uploadProblem.message}
        <small><RequestReference requestId={uploadProblem.requestId} local={uploadProblem.local} /></small>
        {#if uploadProblem.retryFiles}
          <a href={folderUrl(folder)} data-sveltekit-reload>Retry opening files</a>
        {/if}
      </p>
    {/if}
  </div>
{/snippet}

{#snippet uploadAction()}
  <button type="button" class="primary" aria-disabled={!!attempt} bind:this={uploadButton} onclick={() => chooseFile()}>Upload file</button>
{/snippet}

{#snippet plan(active: 'drive' | 'bundle' | null)}
  <section class="storage" aria-labelledby="plan-heading">
    <h2 id="plan-heading">Plan</h2>
    <p>{active === 'bundle' ? 'Suite bundle' : active === 'drive' ? 'Drive plan' : 'No active Drive plan'}</p>
    {#if !active}
      <form method="POST" action="?/upgrade">
        <button type="submit" class="secondary">Upgrade</button>
      </form>
    {/if}
  </section>
{/snippet}

{#if data.workspace && listing}
  <a class="skip-files" href="#workspace-files">Skip to files</a>
  <div class="workspace">
    <aside class="sidebar">
      <a class="brand" href="/"><span class="brand-mark" aria-hidden="true"></span>{data.appName}</a>
      <nav aria-label="Workspace">
        <a class="sidebar-link" href="/" aria-current={folder ? undefined : 'page'}><span class="folder-icon" aria-hidden="true"></span>My files</a>
        {#if library?.lifecycle}
          <a class="sidebar-link" href="/data">{library.canExport ? 'Trash and export' : 'Trash'}</a>
        {/if}
        {#if library?.shares}<a class="sidebar-link" href="/links">Share links</a>{/if}
      </nav>
      {#if data.billing}
        {@render plan(data.billing.plan)}
      {/if}
      <section class="storage" aria-labelledby="storage-heading">
        <h2 id="storage-heading">Storage</h2>
        {#if transfers}
          <meter aria-labelledby="storage-heading" value={transfers.quota.used + transfers.quota.reserved} max={transfers.quota.limit}></meter>
          <p>{bytes(transfers.quota.used)} of {bytes(transfers.quota.limit)} used</p>
          {#if transfers.quota.reserved}<p>{bytes(transfers.quota.reserved)} reserved</p>{/if}
        {:else if quota && remaining !== null}
          {#if quota.limit > 0}
            <meter aria-labelledby="storage-heading" value={quota.limit - remaining} max={quota.limit}></meter>
          {/if}
          <p data-storage-bytes={quota.used}>{bytes(quota.used, 1000)} used</p>
          <p role="status" data-storage-remaining={remaining}>{bytes(remaining, 1000)} of {bytes(quota.limit, 1000)} available</p>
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

    <main class="files" id="workspace-files" tabindex="-1">
      {#if data.preview}<p class="preview-note">Test workspace · Use synthetic files only</p>{/if}
      {#if data.readOnly}
        <p class="notice">This workspace is read-only. You can still download files{library?.lifecycle && library.canExport ? ' and export your workspace' : ''}.</p>
      {/if}
      {#if library?.search && !moving}
        <form class="search compact" role="search" action="/search" method="POST">
          <label class="visually-hidden" for="files-search">Search files and folders by name</label>
          <div class="search-row">
            <input id="files-search" type="search" name="q" placeholder="Search by name" maxlength="120" autocomplete="off" enterkeyhint="search" required />
            <button type="submit" class="secondary">Search</button>
          </div>
        </form>
      {/if}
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
        {:else if !moving && writable}
          <div class="actions">
            <button type="button" class="secondary" onclick={() => show('folder')}>New folder</button>
            {#if uploads}
              {#if !firstUpload}{@render uploadAction()}{/if}
              <input type="file" aria-label="Choose a file to upload" hidden bind:this={uploadInput} onchange={pick} />
            {/if}
          </div>
        {/if}
      </header>

      {#if moving}
        <form class="transfer" method="POST" action={actionUrl('move')} use:enhance={submitChange} aria-labelledby="move-title">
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
          {#if sending}
            <progress aria-label={'Uploading ' + attempt.file.name} max={Math.max(attempt.file.size, 1)} value={sent}></progress>
          {/if}
          {#if writable && transfer !== 'uploading' && transfer !== 'idle'}
            <div class="actions">
              <button type="button" class="secondary" aria-disabled={transfer !== 'failed'}
                onclick={() => transfer === 'failed' && discardUpload()}>Discard upload</button>
              {#if canRetry}
                <button type="button" class="primary" aria-disabled={transfer !== 'failed'}
                  onclick={(event) => transfer === 'failed' && sendUpload(event.currentTarget)}>Retry upload</button>
              {/if}
            </div>
          {/if}
        </section>
      {/if}

      {@render uploadNotice()}
      <div role="status">{#if folderOffline}<p class="notice">Reconnect to open this folder.</p>{/if}</div>
      <div role="status">{#if uploadStatus || status}<p class="notice">{uploadStatus || status}</p>{/if}</div>
      <div role="status">
        {#if form && form.action !== 'signIn' && !form.requestId && !changeError}<p class="notice">{form.message}</p>{/if}
      </div>
      <div role="alert">
        {#if changeError}
          <p class="notice error">{changeError.message} <small><RequestReference requestId={changeError.requestId} local={changeError.local} /></small></p>
        {:else if form?.requestId && form.requestId !== handledDialogErrorId}
          <p class="notice error">{form.message} <small><RequestReference requestId={form.requestId} /></small></p>
        {/if}
      </div>
      {#each (writable ? pendingUploads : []).filter((pending) => pending.id !== attempt?.id) as pending (pending.id)}
        <form class="transfer pending" method="POST" action={actionUrl('discard')} use:enhance={submitChange}>
          <div><strong>{pending.name}</strong><p>Upload pending · {bytes(pending.size)} reserved</p></div>
          <input type="hidden" name="id" value={pending.id} />
          <div class="actions">
            {#if library?.uploads}
              <button type="button" class="primary" aria-disabled={!!attempt} aria-label={'Resume upload ' + pending.name} onclick={() => chooseFile(pending)}>Resume upload</button>
            {/if}
            <button type="submit" class="secondary" aria-label={'Discard upload ' + pending.name}>Discard upload</button>
          </div>
        </form>
      {/each}

      {#if listing.entries.length}
        <div class="table-wrap">
          <table aria-label="Files and folders">
            <thead><tr><th scope="col">Name</th><th scope="col" class="file-detail">Modified</th><th scope="col" class="file-detail">Size</th>{#if !moving}<th scope="col" class="file-actions">Actions</th>{/if}</tr></thead>
            <tbody>
              {#each listing.entries as entry (entry.id)}
                {@const modified = new Date(entry.modifiedAt).toISOString()}
                <tr>
                  <th scope="row">
                    <div class="entry-name">
                      <span class:folder-icon={entry.kind === 'folder'} class:file-icon={entry.kind === 'file'} aria-hidden="true"></span>
                      {#if entry.kind === 'folder' && entry.id !== moving?.id}<a href={folderUrl(entry.id)}>{entry.name}</a>{:else}<span>{entry.name}</span>{/if}
                    </div>
                    <div class="file-meta">
                      <span>Modified <time datetime={modified}>{date.format(entry.modifiedAt)}</time></span>
                      {#if entry.kind === 'file'}<span>Size {bytes(entry.size)}</span>{/if}
                    </div>
                  </th>
                  <td class="file-detail"><time datetime={modified}>{date.format(entry.modifiedAt)}</time></td>
                  <td class="file-detail">{entry.kind === 'file' ? bytes(entry.size) : '—'}</td>
                  {#if !moving}<td>
                    <div class="row-actions">
                      {#if entry.kind === 'file' && library?.uploads && entry.stored && canView(entry.name)}
                        <a class="plain" aria-label={'Open ' + entry.name} href={viewPath(entry.id)}>Open</a>
                      {/if}
                      {#if entry.kind === 'file' && (transfers || (library?.uploads && entry.stored))}
                        <!-- The router would wait for this page to unload and skip beforeNavigate from then on, so keep the click from it.
                          During an upload, `download` also keeps a failed download from replacing the page. -->
                        <a class="plain" aria-label={'Download ' + entry.name} href={'/api/download/' + entry.id}
                          download={sending ? '' : undefined} onclickcapture={(event) => event.stopPropagation()}>Download</a>
                      {/if}
                      {#if library?.shares && writable && (entry.kind === 'folder' || entry.stored)}
                        <a class="plain" aria-label={'Share ' + entry.name} href={'/links?item=' + entry.id}>Share</a>
                      {:else if library?.sharing && !library.shares && !library.closure && entry.kind === 'file' && entry.stored}
                        <a class="plain" aria-label={'Share ' + entry.name} href={'/sharing/' + entry.id}>Share</a>
                      {/if}
                      {#if writable}
                        <button type="button" class="plain" aria-label={'Rename ' + entry.name} onclick={() => show('rename', entry)}>Rename</button>
                      {/if}
                      {#if transfers && writable}
                        <button type="button" class="plain" aria-label={'Delete ' + entry.name} onclick={() => show('delete', entry)}>Delete</button>
                      {:else if writable}
                        <a class="plain" aria-label={'Move ' + entry.name} href={folderUrl(folder, entry.id)}>Move</a>
                        {#if library?.lifecycle}
                          <form method="POST" action={actionUrl('trash')} use:enhance={submitChange}>
                            <input type="hidden" name="id" value={entry.id} />
                            <button type="submit" class="plain" aria-label={'Move to Trash: ' + entry.name}>Move to Trash</button>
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
            {:else if firstUpload}
              No files yet
            {:else}
              {pendingUploads.length ? 'No completed files' : 'This folder is empty'}
            {/if}
          </h2>
          {#if firstUpload}
            {@render uploadAction()}
          {:else if !moving && writable}
            <p>{uploads ? 'Upload a file or create a folder here.' : 'Create a folder here.'}</p>
          {/if}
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

  {#if writable}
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
        <div role="alert">
          {#if dialogError}
            <p class="notice error">{dialogError.message} <small><RequestReference requestId={dialogError.requestId} local={dialogError.local} /></small></p>
          {/if}
        </div>
        <div class="actions dialog-actions">
          <!-- svelte-ignore a11y_autofocus (default to the safe action in a destructive modal) -->
          <button type="button" autofocus={operation === 'delete'} class="secondary" disabled={submitting} onclick={() => dialog?.close()}>Cancel</button>
          <button type="submit" class:primary={operation !== 'delete'} class:danger={operation === 'delete'} disabled={submitting}>
            {operation === 'folder' ? 'Create folder' : operation === 'rename' ? 'Save name' : 'Delete item'}
          </button>
        </div>
      </form>
    </dialog>
  {/if}
{:else if data.billing}
  <main class="welcome">
    <section class="sign-in" aria-labelledby="pilot-title">
      <h1 id="pilot-title">{data.appName || 'Files'}</h1>
      {@render plan(data.billing.plan)}
      {#if data.billing.plan}
        <form method="POST" action="?/enroll">
          <button type="submit" class="primary">Open workspace</button>
        </form>
      {:else}
        <p>Upgrade to open a workspace in this test pilot.</p>
      {/if}
      {#if form?.requestId}
        <p class="notice error" role="alert">{form.message} <small><RequestReference requestId={form.requestId} /></small></p>
      {/if}
      <form method="POST" action="?/signOut">
        <button type="submit" class="plain">Sign out</button>
      </form>
    </section>
  </main>
{:else}
  <main class="welcome">
    <section class="sign-in" aria-labelledby="sign-in-title">
      <span class="brand-mark" aria-hidden="true"></span>
      <h1 id="sign-in-title">{data.appName || 'Files'}</h1>
      {#if data.preview}<p>Enter your preview key to open a workspace with synthetic files.</p>{:else}<p>Sign in with your account to access your files.</p>{/if}
      {@render uploadNotice()}
      <form method="POST" action="?/signIn" use:enhance={submitSignIn} aria-labelledby="sign-in-title">
        {#if data.preview}
          <label for="preview-key">Preview key</label>
          <input id="preview-key" type="password" name="previewKey" required maxlength="128"
            bind:this={previewKey} aria-invalid={!signInError && form?.problem === 'forbidden' ? true : undefined}
            aria-describedby={signInError || form?.requestId ? 'sign-in-error' : undefined} />
        {:else if data.acceptsInvites}
          <label for="invite-code">Drive invitation code</label>
          <input id="invite-code" type="password" name="inviteCode" maxlength="64" autocomplete="one-time-code"
            autocorrect="off" autocapitalize="none" spellcheck="false"
            bind:this={inviteCode} aria-invalid={!signInError && form?.problem === 'inviteInvalid' ? true : undefined}
            aria-describedby="invite-help sign-in-error" />
          <small id="invite-help">Enter your code on your first sign-in. Returning members can leave it blank.</small>
        {/if}
        <div id="sign-in-error" aria-live="polite">
          {#if signInError}
            <p class="notice error">Sign-in did not finish. Check your connection and try again.
              <small><RequestReference requestId={signInError.requestId} local={signInError.local} /></small>
            </p>
          {:else if form?.requestId}
            <p class="notice error">Sign-in could not finish. {form.message} <small><RequestReference requestId={form.requestId} /></small></p>
          {/if}
        </div>
        <button type="submit" class="primary" disabled={signingIn}>
          {signingIn ? 'Signing in…' : signInError || form?.requestId ? 'Retry sign-in' : data.preview ? 'Open preview' : 'Sign in'}
        </button>
      </form>
    </section>
  </main>
{/if}
