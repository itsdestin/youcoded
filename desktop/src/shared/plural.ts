// plural(1204, "install") → "1,204 installs"; plural(3, "entry", "entries") → "3 entries".
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`;
}
