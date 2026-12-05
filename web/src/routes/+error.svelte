<script lang="ts">
  import { page } from '$app/state';
  const signIn = $derived(page.url.pathname === '/auth/callback' || page.url.searchParams.has('/signIn'));
  const title = $derived(signIn ? 'Sign-in could not finish.' : page.error?.message ?? 'Request failed');
</script>

<svelte:head><title>{title}</title></svelte:head>

<section class="support-page">
  <h1>{title}</h1>
  <p>Request ID <code data-request-id>{page.error?.requestId}</code></p>
  {#if signIn}
    {#if page.error?.message}<p>{page.error.message}</p>{/if}
    <a href="/" data-sveltekit-reload>Retry sign-in</a>
  {:else if page.error?.retryFiles}
    <p>Reload to try opening your files again.</p>
    <a href={page.url.pathname + page.url.search} data-sveltekit-reload>Retry opening files</a>
  {:else}
    <a href="/">Go to files</a>
  {/if}
</section>
