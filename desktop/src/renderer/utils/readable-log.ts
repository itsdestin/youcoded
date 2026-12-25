/** The app log's JSON entries as one readable line each, for a person to check before posting. Other lines pass. */
export function readableLog(raw: string): string {
  return raw.split('\n').map((line) => {
    try {
      const { ts, level, component, msg, pid: _pid, ...extra } = JSON.parse(line);
      if (typeof ts !== 'string' || typeof msg !== 'string') return line;
      const flat = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s*\n\s*/g, ' ');
      const rest = Object.entries(extra).map(([k, v]) => `${k}=${flat(v)}`).join(' ');
      return `${ts.slice(0, 19).replace('T', ' ')} ${level} ${component}: ${flat(msg)}${rest ? ` · ${rest}` : ''}`;
    } catch {
      return line; // benign: not a JSON entry, shown as it is
    }
  }).join('\n');
}
