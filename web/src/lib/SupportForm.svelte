<script lang="ts">
  import RequestReference from './RequestReference.svelte';
  import { supportEmailLimit, supportMessageLimit, supportRequestIdPattern } from './support';
  import type { SupportFormData, SupportFormResult } from './server/support';

  let { data, form, action }: { data: SupportFormData; form: SupportFormResult | null; action: string } = $props();
  const failure = $derived(form && 'error' in form ? form : null);
  const values = $derived(failure?.values);
</script>

{#if form && 'saved' in form}
  <p class="notice" role="status">Your message was saved.</p>
{:else if data.enabled}
  {#if failure}
    <p class="notice error" role="alert">
      {failure.error}
      <small><RequestReference requestId={failure.requestId} /></small>
    </p>
  {/if}
  <form method="POST" {action}>
    <input type="hidden" name="submissionId" value={values?.submissionId || data.submissionId} />

    <label for="support-request-id">Request ID (optional)</label>
    <input id="support-request-id" name="reportedRequestId" type="text"
      value={values?.reportedRequestId ?? data.reportedRequestId}
      maxlength="36" pattern={supportRequestIdPattern} aria-describedby="support-request-id-hint"
      autocomplete="off" autocapitalize="none" spellcheck="false" />
    <p id="support-request-id-hint" class="hint">Use the ID shown with the error, if you have one.</p>

    <label for="support-email">Reply email (optional)</label>
    <input id="support-email" name="replyEmail" type="email" autocomplete="email"
      maxlength={supportEmailLimit} value={values?.replyEmail ?? ''} />

    <label for="support-message">Message (required)</label>
    <textarea id="support-message" name="message" rows="6" required
      maxlength={supportMessageLimit} aria-describedby="support-message-hint" value={values?.message ?? ''}></textarea>
    <p id="support-message-hint" class="hint">Leave out passwords, download links, and private file contents.</p>

    <button class="primary" type="submit">Send message</button>
  </form>
{:else}
  <p class="notice error" role="alert">
    {failure?.error ?? 'Support messages are temporarily unavailable. Try again later.'}
    <small>Request ID <code data-request-reference>{failure?.requestId ?? data.requestId}</code></small>
  </p>
{/if}

<style>
  form { max-inline-size: 32rem; }
  .hint { margin-block-start: .25rem; color: var(--suite-color-muted); font-size: .9rem; }
  .primary { margin-block-start: var(--suite-space-2); }
  form input:not([type='hidden']), textarea {
    inline-size: 100%;
    padding: .5rem .65rem;
    border: 1px solid var(--suite-color-muted);
    border-radius: .45rem;
    background: var(--suite-color-surface);
    color: var(--suite-color-text);
    font: inherit;
  }
  textarea { display: block; resize: vertical; }
  :is(input, textarea):focus-visible { outline: 3px solid var(--suite-color-accent); outline-offset: 3px; }
</style>
