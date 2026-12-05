<script lang="ts">
  import { supportReportPath } from 'suite-web-shell/support-navigation';
  let { requestId, local = false }: { requestId: string; local?: boolean } = $props();
</script>

{local ? 'Client request ID' : 'Request ID'} <code data-request-reference={local ? undefined : ''}>{requestId}</code>
<a href={supportReportPath}>Report a problem</a>
