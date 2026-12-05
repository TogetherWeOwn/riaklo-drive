<script lang="ts">
  import { supportReportPath } from 'suite-web-shell/support-navigation';
</script>

<nav aria-label="Support">
  <a href="/support">Help and FAQs</a>
  <a href="/support/export">How to export your files</a>
  <a href={supportReportPath}>Report a problem</a>
  <a href="/support/contact">Contact support</a>
</nav>

<style>
  nav { display: flex; flex-wrap: wrap; gap: .5rem 1.25rem; }
</style>
