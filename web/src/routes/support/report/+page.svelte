<script lang="ts">
  import SupportForm from '$lib/SupportForm.svelte';
  import type { PageProps } from './$types';
  let { data, form }: PageProps = $props();
</script>

<svelte:head><title>Report a problem · {data.appName}</title></svelte:head>

<section class="support-page">
  <h1>Report a problem</h1>
  <p>Describe what you tried, what you expected, and what happened.</p>
  <SupportForm {data} {form} action="/support/report" />
</section>
