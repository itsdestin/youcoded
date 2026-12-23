// Text helpers shared by the shell tools and ShellRegistry. A separate module
// because a two-way import with bash.ts would leave one side undefined at load.

/** Printed after the user's command so bash.ts can read back the final $PWD. */
export const CWD_SENTINEL = '__YC_CWD__';

/** Announces the temp file of exported vars, only with `persistent_env: true` (withCwdProbe()). */
export const ENV_SENTINEL = '__YC_ENVFILE__';

/** Strip CSI and OSC sequences: not every tool honours NO_COLOR. */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

/** Turn a redrawing progress bar into lines. Without this a run is one endless
 *  unfinished line that the 200-line ring cannot trim. CRLF collapses first. */
export function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Drop the probe's sentinel lines. Filtered on READ: a handed-off command prints
 *  them into the streaming log when it exits. */
export function stripSentinelLines(text: string): string {
  if (!text.includes(CWD_SENTINEL) && !text.includes(ENV_SENTINEL)) return text;
  return text
    .split('\n')
    .filter((line) => !line.startsWith(CWD_SENTINEL) && !line.startsWith(ENV_SENTINEL))
    .join('\n');
}
