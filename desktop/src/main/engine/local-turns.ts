// Chat turns on a local model that are under way. Between two steps (a tool running, a permission question) nothing
// streams, so the engine's own request count cannot tell that a reply is unfinished.
const open = new Set<symbol>();

export function holdLocalTurn(): () => void {
  const hold = Symbol();
  open.add(hold);
  return () => { open.delete(hold); };
}

export function localTurnOpen(): boolean { return open.size > 0; }
