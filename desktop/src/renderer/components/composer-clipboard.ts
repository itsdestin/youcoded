// Is this clipboard a picture, rather than words with a picture? Chrome's "Copy
// image" adds an <img> HTML snippet a textarea cannot paste. Real words still win
// (a page selection; a spreadsheet range also carries a picture).
export function isImageOnlyClipboard(data: Pick<DataTransfer, 'items' | 'getData'>): boolean {
  if (!Array.from(data.items ?? []).some((item) => item.type.startsWith('image/'))) return false;
  const html = data.getData('text/html');
  let imageSources: string[] = [];
  if (html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    // Real words in the HTML → the person copied text; let the normal paste run.
    if ((doc.body.textContent ?? '').trim()) return false;
    imageSources = Array.from(doc.images, (img) => img.getAttribute('src') ?? '');
  }
  const plain = data.getData('text/plain').trim();
  // No plain text, or the plain text is only the picture's own address.
  return !plain || imageSources.includes(plain);
}
