<script lang="ts">
  import type { PageProps } from './$types';
  let { data }: PageProps = $props();
</script>

<svelte:head><title>Help and FAQs · {data.appName}</title></svelte:head>

<section class="support-page">
  <h1>Help and FAQs</h1>

  <section>
    <h2>How do I download a file?</h2>
    <p>Open <a href="/">My files</a> and choose <strong>Download</strong> next to the file.</p>
  </section>

  <section>
    <h2>How do I get a copy of my workspace?</h2>
    <p>Use the manifest in <strong>Trash and export</strong> to download your files, including files still in Trash. Follow the <a href="/support/export">export instructions</a> to save every page of the manifest and its files.</p>
  </section>

  <section>
    <h2>Can I recover a file from Trash?</h2>
    <p>Open <strong>Trash and export</strong> and choose <strong>Restore</strong> next to the item. Trashed items are permanently deleted after 30 days.</p>
  </section>

  <section>
    <h2>What should I include when something goes wrong?</h2>
    <p><a href="/support/report">Report the problem</a> with what you were trying to do and the request ID from the error. For other questions, <a href="/support/contact">contact support</a>.</p>
  </section>
</section>
