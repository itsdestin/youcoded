// Alliterative titles ("Rowan the Relentless Researcher") so several children of one
// role read as distinct. First names are shared across roles and drawn without
// replacement per parent (the caller owns `taken`); the descriptor follows the role.
import namePools from './name-pools.json';

interface NamePools {
  firstNames: string[];
  descriptors: Record<string, string[]>;
}

const POOLS = namePools as NamePools;

// Role label for the title; deliberately not imported from the registry.
const ROLE_LABELS: Record<string, string> = {
  explorer: 'Explorer',
  researcher: 'Researcher',
  reviewer: 'Reviewer',
  worker: 'Worker',
};

// Exported so tests can reach pool exhaustion.
export const POOL_SIZE = POOLS.firstNames.length;

export function assignSpecialistName(agentType: string, taken: Set<string>): { name: string; title: string } {
  const role = ROLE_LABELS[agentType] ?? agentType;
  const descriptors = POOLS.descriptors[agentType] ?? POOLS.descriptors.worker;
  const available = POOLS.firstNames.filter((n) => !taken.has(n));

  if (available.length > 0) {
    const name = available[Math.floor(Math.random() * available.length)];
    const descriptor = descriptors[Math.floor(Math.random() * descriptors.length)];
    return { name, title: `${name} the ${descriptor} ${role}` };
  }

  // Pool exhausted: number by taken.size so overflow titles never collide.
  const n = taken.size + 1;
  const title = `${role} ${n}`;
  return { name: title, title };
}
