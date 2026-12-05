<script lang="ts">
  import RequestReference from '#lib/RequestReference.svelte';
  import { bytes } from '#lib/format.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });
  const listing = $derived(data.listing);
  const paged = $derived(!!listing && (!!listing.previous || !!listing.next));

  function folderUrl(id: string) {
    return `/?${new URLSearchParams({ folder: id })}`;
  }
  function pageUrl(key: 'before' | 'after', value: string) {
    return `/search?${new URLSearchParams({ q: data.query, [key]: value })}`;
  }
</script>

<svelte:head>
  <title>{data.query ? `Search “${data.query}”` : 'Search'} · {data.appName}</title>
</svelte:head>

<main class="search-page">
  <a href="/">Go to files</a>
  <h1>Search files</h1>
  <form class="search" role="search" action="/search" method="GET">
    <label for="search-query">Search files and folders by name</label>
    <div class="search-row">
      <input id="search-query" type="search" name="q" value={data.query} maxlength="120" autocomplete="off" enterkeyhint="search"
        aria-describedby="search-help" aria-invalid={data.failure ? true : undefined} />
      <button type="submit" class="primary">Search</button>
    </div>
    <small id="search-help">Matches any part of a name, ignoring uppercase and lowercase. Only your own files are searched.</small>
  </form>

  <div aria-live="polite">
    {#if data.failure}
      <p class="notice error" role="alert">{data.failure.message}
        <small><RequestReference requestId={data.failure.requestId} /></small>
      </p>
    {:else if !listing}
      <p class="hint">Enter part of a file or folder name to search.</p>
    {:else if listing.hits.length}
      <p class="hint">{listing.hits.length} {listing.hits.length === 1 ? 'result' : 'results'} on this page for “{listing.query}”</p>
    {:else if !paged}
      <div class="empty">
        <span class="folder-icon" aria-hidden="true"></span>
        <h2>No matches for “{listing.query}”</h2>
        <p>Check the spelling or try a shorter part of the name. Items in Trash are not searched.</p>
      </div>
    {:else}
      <p class="hint">No results on this page for “{listing.query}”</p>
    {/if}
  </div>

  {#if listing?.hits.length}
    <ul class="search-results" aria-label="Search results">
      {#each listing.hits as hit (hit.id)}
        {@const modified = new Date(hit.modifiedAt).toISOString()}
        <li>
          <div class="entry-name">
            <span class:folder-icon={hit.kind === 'folder'} class:file-icon={hit.kind === 'file'} aria-hidden="true"></span>
            {#if hit.kind === 'folder'}<a href={folderUrl(hit.id)}>{hit.name}</a>{:else}<span>{hit.name}</span>{/if}
          </div>
          <p class="hit-path">
            <span class="visually-hidden">In folder </span>
            <a href="/">My files</a>
            {#each hit.path as ancestor (ancestor.id)}
              <span aria-hidden="true">/</span><a href={folderUrl(ancestor.id)}>{ancestor.name}</a>
            {/each}
          </p>
          <p class="hit-meta">
            <span>{hit.kind === 'folder' ? 'Folder' : 'File'}</span>
            {#if hit.kind === 'file'}<span>{bytes(hit.size)}</span>{/if}
            <span>Modified <time datetime={modified}>{date.format(hit.modifiedAt)}</time></span>
          </p>
          {#if hit.kind === 'file' && hit.stored && data.download}
            <p class="actions">
              <a class="plain" aria-label={'Download ' + hit.name} href={'/api/download/' + hit.id} data-sveltekit-reload>Download</a>
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if listing && paged}
    <nav class="crumbs" aria-label="Search result pages">
      {#if listing.previous}<a href={pageUrl('before', listing.previous)}>Previous page</a>{/if}
      {#if listing.next}<a href={pageUrl('after', listing.next)}>Next page</a>{/if}
    </nav>
  {/if}
</main>
