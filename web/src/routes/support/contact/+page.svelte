<script lang="ts">
  import SupportForm from '#lib/SupportForm.svelte';
  import type { PageProps } from './$types';
  let { data, form }: PageProps = $props();
</script>

<svelte:head><title>Contact support · {data.appName}</title></svelte:head>

<section class="support-page">
  <h1>Contact support</h1>
  <p>Send a question about your files or workspace.</p>
  <SupportForm {data} {form} action="/support/contact" />
</section>
