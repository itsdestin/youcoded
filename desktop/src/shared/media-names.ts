// Maker names as the cards show them: the catalog's label carries the company ("Google Nano Banana 2.1"), the card shows
// name and paid service apart. Shared so both sides split it the same way.
const SERVICE_PREFIX = /^(Google|OpenAI|OpenRouter)\s+(?=\S)/;
export function shortMakerName(label: string): string {
  return label.replace(SERVICE_PREFIX, '');
}
