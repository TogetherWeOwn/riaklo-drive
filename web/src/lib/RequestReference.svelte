<script lang="ts">
  import { reportProblemHref } from './support';
  let { requestId, local = false }: { requestId: string; local?: boolean } = $props();
</script>

{local ? 'Client request ID' : 'Request ID'} <code>{requestId}</code>
<a href={reportProblemHref(requestId)}>Report a problem</a>
