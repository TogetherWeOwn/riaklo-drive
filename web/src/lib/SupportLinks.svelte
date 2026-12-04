<script lang="ts">
  import { reportProblemHref } from './support';
  let { requestId }: { requestId?: string } = $props();
</script>

<nav aria-label="Support">
  <a href="/support">Help and FAQs</a>
  <a href="/support/export">How to export your files</a>
  <a href={reportProblemHref(requestId)}>Report a problem</a>
  <a href="/support/contact">Contact support</a>
</nav>

<style>
  nav { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; }
</style>
