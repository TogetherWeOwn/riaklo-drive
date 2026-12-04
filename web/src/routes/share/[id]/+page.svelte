<script lang="ts">
  import { page } from '$app/state';
  import RequestReference from '$lib/RequestReference.svelte';
  import type { PageProps } from './$types';
  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>Shared file · {data.appName}</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<main class="share-page">
  <h1>{data.name}</h1>
  <p>{new Intl.NumberFormat('en').format(data.size)} bytes</p>
  <p><a href={`${page.url.pathname}/download`} data-sveltekit-reload>Download file</a></p>
  <p><a href="#report">Report this</a></p>
  <section id="report" aria-labelledby="report-title">
    <h2 id="report-title">Report this file</h2>
    {#if form?.reported}
      <p role="status">Report received. Request ID <code>{form.requestId}</code></p>
    {:else}
      {#if form?.message}<p role="alert">{form.message} <RequestReference requestId={form.requestId} /></p>{/if}
      <form method="POST" action="?/report" aria-labelledby="report-title">
        <label for="reason">Reason (required)</label>
        <select id="reason" name="reason" required>
          <option value="">Select a reason</option>
          <option value="child-safety">Child safety</option>
          <option value="copyright">Copyright</option>
          <option value="other">Other abuse</option>
        </select>
        <button type="submit" class="primary">Send report</button>
      </form>
    {/if}
  </section>
</main>
