<script lang="ts">
  import { defaultShareHours, shareExpiry } from '#lib/shares.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
</script>

<svelte:head><title>Share links · {data.appName}</title></svelte:head>

<main class="share-page">
  <a href="/">Go to files</a>
  <h1>Share links</h1>
  {#if form && 'message' in form}
    <p role="alert">{form.message} Request ID <code data-request-reference>{form.requestId}</code></p>
  {:else if form && 'shareUrl' in form}
    <p role="status">Link created. Copy it now to share it.</p>
    <label for="share-url">Share URL</label>
    <input id="share-url" value={form.shareUrl} readonly />
  {:else if form && 'revoked' in form}
    <p role="status">Link revoked.</p>
  {/if}
  {#if data.readOnly}
    <p>This workspace is read-only. You can still revoke existing share links.</p>
  {:else if data.selected}
    <h2 id="create-share">Share {data.selected.name}</h2>
    <p>Anyone with the link can open the {data.selected.kind} until the link expires or you revoke it.</p>
    <form method="POST" action={'?/create&item=' + data.selected.id} aria-labelledby="create-share">
      <input type="hidden" name="id" value={data.selected.id} />
      <label for="expires">Link expires after</label>
      <select id="expires" name="hours" value={defaultShareHours}>
        {#each shareExpiry as { hours, label }}
          <option value={hours}>{label}</option>
        {/each}
      </select>
      <button type="submit" class="primary">Create link</button>
    </form>
  {/if}
  <h2>Current links</h2>
  {#if data.links.length}
    <ul class="share-links">
      {#each data.links as link (link.id)}
        <li>
          <span>
            {link.name} ·
            {#if link.moderated}
              Disabled by moderation
            {:else if link.closed}
              Workspace closed
            {:else}
              expires <time datetime={new Date(link.expiresAt).toISOString()}>{date.format(link.expiresAt)} UTC</time>
            {/if}
          </span>
          <form method="POST" action={'?/revoke' + (data.selected ? '&item=' + data.selected.id : '')} aria-label={'Revoke link for ' + link.name}>
            <input type="hidden" name="id" value={link.id} />
            <button type="submit" class="secondary">Revoke</button>
          </form>
        </li>
      {/each}
    </ul>
  {:else}
    <p>No current links.</p>
  {/if}
</main>
