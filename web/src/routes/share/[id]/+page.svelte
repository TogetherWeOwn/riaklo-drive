<script lang="ts">
  import RequestReference from '#lib/RequestReference.svelte';
  import { reportReasons } from '#lib/shares.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const reportAction = $derived(`?/report${data.item ? '&item=' + data.item : ''}#report`);
</script>

<svelte:head><title>Shared {data.entry.kind} · {data.appName}</title></svelte:head>

<main class="share-page">
  {#if data.entry.parent}
    <a href={data.path + '?item=' + data.entry.parent}>Back to shared folder</a>
  {/if}
  <h1>{data.entry.name}</h1>
  {#if data.download}
    {#if data.size !== null}<p>{new Intl.NumberFormat('en').format(data.size)} bytes</p>{/if}
    <a href={data.download} data-sveltekit-reload>Download</a>
  {:else}
    {#if data.entries.length}
      <ul>
        {#each data.entries as entry (entry.id)}
          <li><a href={data.path + '?item=' + entry.id}>{entry.name}</a> <span>({entry.kind})</span></li>
        {/each}
      </ul>
    {:else}
      <p>No shared items on this page.</p>
    {/if}
    {#if data.next}
      <a href={data.path + '?item=' + data.entry.id + '&after=' + data.next}>Next page</a>
    {/if}
  {/if}

  <p><a href="#report">Report this</a></p>
  <section id="report" aria-labelledby="report-title">
    <h2 id="report-title">Report this item</h2>
    {#if form && 'reported' in form}
      <p role="status">Report received. Request ID <code>{form.requestId}</code></p>
    {:else}
      {#if form && 'message' in form}
        <p role="alert">{form.message} <RequestReference requestId={form.requestId} /></p>
      {/if}
      <form method="POST" action={reportAction} aria-labelledby="report-title">
        <label for="reason">Reason (required)</label>
        <select id="reason" name="reason" required>
          <option value="">Select a reason</option>
          {#each Object.entries(reportReasons) as [reason, label]}
            <option value={reason}>{label}</option>
          {/each}
        </select>
        <button type="submit" class="secondary">Send report</button>
      </form>
    {/if}
  </section>
</main>
