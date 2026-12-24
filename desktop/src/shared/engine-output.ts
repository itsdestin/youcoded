// An engine that dies at start explains itself in its log. The error keeps one plain sentence first and the log
// after a marker, so a screen can fold the log away instead of showing it as the sentence.
const MARK = '\nEngine output:\n';
const FAILURE_LINE = /\b(error|failed|fatal|cannot|couldn'?t|could not|unable|not found|in use)\b/i;

export function engineStartupMessage(output: string): string {
  const said = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => FAILURE_LINE.test(l)).pop();
  const quote = said ? ` It said: ${said.length > 200 ? `${said.slice(0, 200)}…` : said}` : '';
  return `The local engine exited during startup.${quote}${MARK}${output}`;
}

export function splitEngineOutput(message: string): { line: string; output: string | null } {
  const at = message.indexOf(MARK);
  return at < 0 ? { line: message, output: null } : { line: message.slice(0, at), output: message.slice(at + MARK.length) };
}
