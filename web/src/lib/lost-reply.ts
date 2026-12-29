import { invalidateAll } from '$app/navigation';

/** What to show when a change got no usable answer. By default SvelteKit replaces the page, and a running upload with it. */
export function lostReply(error?: App.Error) {
  return {
    message: 'Drive did not confirm this change. It may already be saved. Check your files before you try again.',
    requestId: error?.requestId ?? crypto.randomUUID(),
    local: !error?.requestId
  };
}

/** Show what was saved. A refresh that fails replaces the page too, so ask first. */
export async function refreshIfReachable() {
  const reachable = await fetch(location.href, { method: 'HEAD', signal: AbortSignal.timeout(10_000) })
    .then(({ ok }) => ok, () => false);
  if (reachable) await invalidateAll();
}
