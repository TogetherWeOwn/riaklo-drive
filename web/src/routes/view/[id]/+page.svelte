<script lang="ts">
  import RequestReference from '#lib/RequestReference.svelte';
  import { bytes } from '#lib/format.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head><title>{data.name} · {data.appName}</title></svelte:head>

<main class="viewer">
  <header class="viewer-bar">
    <a class="plain" href={data.back}>Back to files</a>
    <h1 class="viewer-name">{data.name}</h1>
    <p class="viewer-size">{bytes(data.size)}</p>
    <a class="plain" href={data.download}>Download</a>
  </header>

  <section class="viewer-stage" aria-label="Preview of {data.name}">
    {#if data.kind === 'image'}
      <img src={data.source} alt={data.name} decoding="async" />
    {:else if data.kind === 'pdf'}
      <object data={data.source} type="application/pdf" aria-label={data.name}>
        <p>This browser cannot show the PDF here. <a href={data.source} target="_blank" rel="noopener">Open it in a new tab</a> or download it.</p>
      </object>
    {:else if data.kind === 'audio'}
      <audio controls preload="metadata" src={data.source} aria-label={data.name}>
        <p>This browser cannot play the audio here. Download it instead.</p>
      </audio>
    {:else if data.kind === 'video'}
      <!-- svelte-ignore a11y_media_has_caption: members' own videos have no caption track to attach -->
      <video controls playsinline preload="metadata" src={data.source} aria-label={data.name}>
        <p>This browser cannot play the video here. Download it instead.</p>
      </video>
    {:else if data.text === null}
      <p class="viewer-note">This file does not look like text, so it cannot be previewed. Download it to open it.</p>
    {:else}
      {#if data.truncated}
        <p class="viewer-note">Showing the first {bytes(data.textLimit)} of {bytes(data.size)}. Download the file to read the rest.</p>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex: a scrollable text region must take keyboard focus -->
      <pre class="viewer-text" tabindex="0" aria-label={data.name}>{data.text}</pre>
    {/if}
  </section>

  <footer class="viewer-help">
    <p>Preview not showing? Download the file instead. <RequestReference requestId={data.requestId} /></p>
  </footer>
</main>

<style>
  .viewer { display: flex; flex-direction: column; min-block-size: 100dvh; }
  .viewer-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: .25rem .75rem;
    padding: .5rem 1rem;
    border-block-end: 1px solid var(--line);
    background: #edf5ef;
  }
  .viewer-bar a { display: inline-flex; align-items: center; min-block-size: 2.75rem; }
  .viewer-name { flex: 1 1 12rem; min-inline-size: 0; font-size: 1.1rem; letter-spacing: 0; overflow-wrap: anywhere; }
  .viewer-size { color: var(--muted); }
  .viewer-stage {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: .75rem;
    min-inline-size: 0;
    padding: 1rem;
  }
  .viewer-stage img {
    display: block;
    max-inline-size: 100%;
    max-block-size: calc(100dvh - 10rem);
    object-fit: contain;
  }
  .viewer-stage object { inline-size: 100%; block-size: calc(100dvh - 10rem); min-block-size: 24rem; border: 1px solid var(--line); }
  .viewer-stage audio, .viewer-stage video { inline-size: min(100%, 60rem); }
  .viewer-stage video { max-block-size: calc(100dvh - 10rem); background: #000; }
  .viewer-text {
    align-self: stretch;
    margin: 0;
    padding: 1rem;
    overflow: auto;
    max-block-size: calc(100dvh - 12rem);
    background: white;
    border: 1px solid var(--line);
    border-radius: .5rem;
    font: .95rem/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    tab-size: 4;
  }
  .viewer-note { align-self: stretch; color: var(--muted); }
  .viewer-help { padding: .5rem 1rem 1rem; color: var(--muted); font-size: .9rem; }
</style>
