import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanProjectSkills, scanSkills } from './skill-scanner';
import { buildClaudeCodeContext } from './claude-code-context';
import { collectClaudeContextFiles } from './session-context-files';
import { scanAgyDisk } from './agy/agy-context';
import type { DiscoveryJob, DiscoveryReply } from './session-discovery';

// WHY reuse the existing scanner: project precedence, plugin namespaces and
// frontmatter must remain identical while the blocking reads leave main.
// WHY async: the Antigravity scan reads with fs.promises (agy/agy-context.ts); the others stay synchronous inside it.
export async function runDiscoveryJob(job: DiscoveryJob): Promise<DiscoveryReply> {
  try {
  let value: DiscoveryReply & { ok: true };
  if (job.kind === 'claude-context') {
    const context = buildClaudeCodeContext(job.cwd, job.modelLabel);
    // A skill beats a command of the same name, so commands are told which names are taken.
    const taken = new Set((context.skills ?? []).map((s) => s.id));
    value = { ok: true, value: { ...context, ...await collectClaudeContextFiles(job.cwd, taken) } };
  } else if (job.kind === 'agy-context') {
    value = { ok: true, value: await scanAgyDisk(job.cwd, job.home, job.plugins) };
  } else {
    const seen = new Set<string>();
    const skills = [...scanProjectSkills(job.cwd), ...scanSkills()].filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
    value = { ok: true, value: skills };
  }
  return value;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

if (!isMainThread) void runDiscoveryJob(workerData as DiscoveryJob).then((reply) => parentPort?.postMessage(reply));
