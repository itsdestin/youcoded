// Which part of a bundle a catalog row is, for "Install just this".
/** undefined for parts that cannot be installed on their own (connections, prompts). */
export function partRef(row: { id: string; catalog?: { itemType: string; partOf?: { id: string } } }): string | undefined {
  const parent = row.catalog?.partOf?.id;
  if (!parent || !row.id.startsWith(`${parent}/`)) return undefined;
  const name = row.id.slice(parent.length + 1);
  const kind = row.catalog!.itemType === 'skill' ? 'skill' : row.catalog!.itemType === 'specialist' ? 'agent' : undefined;
  return kind ? `${kind}:${name}` : undefined;
}
