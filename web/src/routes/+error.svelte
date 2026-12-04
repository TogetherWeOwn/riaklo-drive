<script lang="ts">
  import { page } from '$app/state';
</script>

<svelte:head><title>{page.error?.message ?? 'Request failed'}</title></svelte:head>

<section class="support-page">
  <h1>{page.error?.message ?? 'Request failed'}</h1>
  <p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
  {#if page.error?.retryFiles}
    <p>Reload to try opening your files again.</p>
    <a href={page.url.pathname + page.url.search} data-sveltekit-reload>Retry opening files</a>
  {:else}
    <a href="/">Go to files</a>
  {/if}
</section>
