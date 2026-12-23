// The page a citation asked for (`report.pdf#page=3`), held until the PDF viewer for that file takes it.
const wanted = new Map<string, number>();
const listeners = new Set<() => void>();

export function requestPdfPage(artifactId: string, page: number): void {
  wanted.set(artifactId, page);
  listeners.forEach((l) => l());
}

export function takePdfPage(artifactId: string): number | undefined {
  const page = wanted.get(artifactId);
  wanted.delete(artifactId);
  return page;
}

export function onPdfPageRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
