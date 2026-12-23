// A failed helper's report is written for the model: a tag, the helper's name again, and session codes. The
// chat already shows who failed, so it shows only the reason.
// Native specialists are UUIDs, linked agents "acp:<uuid>". Only an id is cut: "the specialist session was no
// longer live" is a sentence.
const ID = String.raw`(?:acp:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
const TRANSCRIPT = new RegExp(String.raw`\.?\s*Partial transcript: specialist session ${ID}\.?\s*$`);
const IN_SENTENCE = new RegExp(String.raw`\bthe specialist session ${ID}`, 'g');
const IN_BRACKETS = new RegExp(String.raw`\s*\(specialist session ${ID}\)`, 'g');

export function specialistFailureText(text: string, keepName = false): string {
  return text
    .replace(keepName ? /^\[Background specialist failed\] / : /^\[Background specialist failed\] [^\n]*?\([^()\n]*\): /, '')
    .replace(TRANSCRIPT, '')
    .replace(IN_SENTENCE, 'the specialist')
    .replace(IN_BRACKETS, '');
}
