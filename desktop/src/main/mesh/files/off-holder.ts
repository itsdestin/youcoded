/** Who a waiting file is said to wait for: a device that is off, and either the only other one or the one that saved this version (the one seen last, if
 *  two share the name). Null = nobody is named. WHY never a device that is on: the screen says it is off. */
export async function offHolder(others: ReadonlyArray<{ id: string; name: string }>, on: readonly string[], adder: () => Promise<string | null>, seenAt: (id: string) => number): Promise<string | null> {
  const off = others.filter((d) => !on.includes(d.id));
  if (others.length === 1) return off[0]?.name ?? null;
  const name = await adder();
  return off.filter((d) => d.name === name).sort((a, b) => seenAt(b.id) - seenAt(a.id))[0]?.name ?? null;
}
