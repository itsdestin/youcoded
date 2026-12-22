// Maker names as the cards show them (card 267, G1). The catalog's label carries the company ("Google Nano Banana 2.1"); the approved card and
// picture box show the name and the PAID service apart: "Nano Banana 2.1 · Google · about $0.03", "Nano Banana 2.1 · $0.03". Shared so both
// sides split it the same way.
const SERVICE_PREFIX = /^(Google|OpenAI|OpenRouter)\s+(?=\S)/;
export function shortMakerName(label: string): string {
  return label.replace(SERVICE_PREFIX, '');
}
