<script lang="ts">
  import RequestReference from '$lib/RequestReference.svelte';
  import type { PageProps } from './$types';
  let { data, form }: PageProps = $props();
</script>

<svelte:head><title>Share a file · {data.appName}</title></svelte:head>

<main class="share-page">
  <a href="/">My files</a>
  <h1>Share {data.name}</h1>
  {#if form?.message}<p role="alert">{form.message} <RequestReference requestId={form.requestId} /></p>{/if}
  {#if data.expiresAt}
    <p>Expires <time datetime={new Date(data.expiresAt).toISOString()}>{new Date(data.expiresAt).toUTCString()}</time>.</p>
    {#if form?.link}
      <label for="public-link">Public link</label>
      <input id="public-link" type="url" readonly value={form.link} />
    {:else if !data.readOnly}
      <p>Revoke the current link to create a new one.</p>
    {/if}
    <form method="POST" action="?/revoke">
      <input type="hidden" name="shareId" value={data.shareId} />
      <button type="submit" class="primary">Revoke link</button>
    </form>
  {:else if data.readOnly}
    <p>New share links are paused while the workspace is read-only.</p>
  {:else}
    <p>Anyone with the link can download this file for seven days.</p>
    <form method="POST" action="?/create"><button type="submit" class="primary">Create link</button></form>
  {/if}
</main>
