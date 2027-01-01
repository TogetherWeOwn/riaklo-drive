type PreloadResult<Data> =
  | { type: 'loaded'; status: number; data: Data }
  | { type: 'error'; error?: { requestId?: string } }
  | { type: 'redirect' };

export function listingNavigation<Data extends { workspace?: unknown }>({
  current, preload, show, goto, folderError
}: {
  current: () => { url: string; data: Data };
  preload: (url: URL) => Promise<PreloadResult<Data>>;
  show: (data: Data) => void;
  goto: (url: URL) => Promise<void>;
  folderError: (requestId?: string) => void;
}) {
  let queue = Promise.resolve();
  let folderRequest = 0;
  let interruptLoad: (() => void) | undefined;
  let refreshNeeded = false;
  let disposed = false;

  // SvelteKit keeps one preload. Reserve it through goto, which consumes the successful folder load.
  function enqueue(task: () => Promise<void>) {
    const operation = queue.then(task);
    queue = operation.catch(() => {});
    return operation;
  }

  const load = (url: URL) => preload(url).catch(() => ({ type: 'error' as const, error: undefined }));
  function listing(result: PreloadResult<Data>) {
    if (result.type === 'loaded' && result.status === 200 && result.data.workspace) return result.data;
  }

  return {
    openFolder(url: URL, traverse?: () => Promise<void>) {
      // History supersedes a pending link even when that link's response is stalled.
      if (traverse) interruptLoad?.();
      const source = current().url;
      const request = ++folderRequest;
      const stillOpening = () => !disposed && request === folderRequest && current().url === source;
      return enqueue(async () => {
        if (!stillOpening()) return;
        const interrupted = new Promise<void>((resolve) => { interruptLoad = resolve; });
        const result = await Promise.race([load(url), interrupted]);
        interruptLoad = undefined;
        if (!result || !stillOpening()) return;
        if (listing(result)) await (traverse ? traverse() : goto(url));
        else folderError(result.type === 'error' ? result.error?.requestId : undefined);
      });
    },
    cancelFolder() {
      folderRequest++;
    },
    deferRefresh() {
      refreshNeeded = true;
    },
    reconnect() {
      return enqueue(async () => {
        if (disposed || !refreshNeeded) return;
        refreshNeeded = false;
        const source = current();
        const url = new URL(source.url);
        url.searchParams.set('refresh', crypto.randomUUID());
        const fresh = listing(await load(url));
        if (disposed) return;
        const visible = current();
        if (fresh && visible.url === source.url && visible.data === source.data) show(fresh);
        else refreshNeeded = true;
      });
    },
    dispose() {
      disposed = true;
    }
  };
}
