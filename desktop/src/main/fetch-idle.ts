// A download that fails only when it goes quiet: a slow one that keeps moving finishes, however long it takes.

export const STALLED_DOWNLOAD = 'The download stopped responding. Try again.';

/** fetch() with the whole body read, giving up after `idleMs` without headers or a new chunk. */
export async function fetchWithIdleLimit(url: string, init: RequestInit = {}, idleMs = 30_000): Promise<Response> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const within = <T>(step: Promise<T>): Promise<T> => {
    clearTimeout(timer);
    // Raced as well as aborted: a dead connection may not answer the abort.
    const stall = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error(STALLED_DOWNLOAD)); abort.abort(); }, idleMs);
    });
    return Promise.race([stall, step]);
  };
  try {
    const res = await within(fetch(url, { ...init, signal: abort.signal }));
    if (!res.body) return res;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await within(reader.read());
      if (done) break;
      chunks.push(value);
    }
    return new Response(Buffer.concat(chunks), { status: res.status, statusText: res.statusText, headers: res.headers });
  } finally {
    clearTimeout(timer);
  }
}
