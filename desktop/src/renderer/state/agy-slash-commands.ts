// Which typed commands YouCoded itself answers in an Antigravity chat. Everything else starting with "/" is agy's own command (or plain text)
// and is sent to agy untouched. WHY a short explicit list: the shared dispatcher also knows commands that only make sense for Claude Code.
const APP_COMMANDS: ReadonlySet<string> = new Set(['/usage', '/cost']);

export function isAppCommandInAgyChat(message: string): boolean {
  return APP_COMMANDS.has(message.trim().split(/\s+/)[0].toLowerCase());
}
