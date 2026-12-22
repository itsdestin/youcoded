// One running job answers every identical request made while it runs; once it settles, the next starts fresh.
export function shareInFlight<T>(): (key: string, run: () => Promise<T>) => Promise<T> {
  let current: { key: string; result: Promise<T> } | null = null;
  return (key, run) => {
    if (current?.key === key) return current.result;
    const result = run();
    current = { key, result };
    // Only clear OUR entry — a request with another key may have replaced it.
    void result.finally(() => { if (current?.result === result) current = null; }).catch(() => {});
    return result;
  };
}
