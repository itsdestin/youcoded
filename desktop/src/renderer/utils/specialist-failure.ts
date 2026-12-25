// A failed helper's report is written for the model: a tag, the helper's name again, and session codes. The
// chat already shows who failed, so it shows only the reason.
// The two set phrases can only be a code. Inside a sentence only a real id is cut (a UUID, or "acp:<uuid>" for a
// linked agent): "the specialist session was no longer live" is prose.
const TRANSCRIPT = /\.?\s*Partial transcript: specialist session [\w:-]+\.?\s*$/;
const IN_BRACKETS = /\s*\(specialist session [\w:-]+\)/g;
const IN_SENTENCE = /\bthe specialist session (?:acp:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export function specialistFailureText(text: string, keepName = false): string {
  return text
    .replace(keepName ? /^\[Background specialist failed\] / : /^\[Background specialist failed\] [^\n]*?\([^()\n]*\): /, '')
    .replace(TRANSCRIPT, '')
    .replace(IN_SENTENCE, 'the specialist')
    .replace(IN_BRACKETS, '');
}
