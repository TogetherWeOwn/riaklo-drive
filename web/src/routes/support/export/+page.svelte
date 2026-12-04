<script lang="ts">
  import type { PageProps } from './$types';
  let { data }: PageProps = $props();
</script>

<svelte:head><title>How to export your files · {data.appName}</title></svelte:head>

<section class="support-page">
  <h1>How to export your files</h1>
  <ol>
    <li>Sign in and open <a href="/data">Trash and export</a> from <strong>My files</strong>.</li>
    <li>Under <strong>Export files</strong>, select <strong>Download export manifest</strong> and open the JSON file in a text editor. It lists your folders and files, including items still in Trash.</li>
    <li>Stay signed in. For each file, add its <code>download</code> path after the manifest’s <code>origin</code> and open the resulting URL in your browser. Save the downloaded file locally. Download links are valid for up to 15 minutes. If a link expires, download that manifest page again for fresh links.</li>
    <li>If <code>next</code> contains a path, add it after the same origin and open it to download the next manifest page. Repeat until <code>next</code> is <code>null</code>.</li>
  </ol>
  <p>Keep the manifests with your downloads if you want to keep a record of the folder structure. Treat the download links as private.</p>
  <p>If you close your workspace, you have 30 days to export its remaining files. Check <strong>Trash and export</strong> for the deadline.</p>
  <p><a href="/support/report">Report a problem</a> if a fresh download link still fails.</p>
</section>
