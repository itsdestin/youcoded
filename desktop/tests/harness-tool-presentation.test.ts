// A 'simplified' profile (small local models) gets each tool's shortDescription
// but keeps every tool. CLOUD_DEFAULT can delegate, so Task and ModelSearch are
// attached on top of the ten CORE tools.
import { describe, it, expect } from 'vitest';
import { makeSession } from './helpers/harness-fakes';
import { CLOUD_DEFAULT } from '../src/main/harness/capability-profile';
import { CORE_TOOLS } from '../src/main/harness/tools';

const CORE_PLUS_CONDITIONAL_TASK = CORE_TOOLS.length + 2; // Task + ModelSearch (Task 14)

describe('simplified tool presentation', () => {
  it('simplified profile hands the model compact descriptions; all ten CORE tools (plus the conditional Task tool) stay present', () => {
    const simplified = (makeSession({ tools: CORE_TOOLS, profile: { ...CLOUD_DEFAULT, maxToolPresentation: 'simplified' } }) as any).buildAiTools();
    const full = (makeSession({ tools: CORE_TOOLS, profile: CLOUD_DEFAULT }) as any).buildAiTools();
        // Compact wording, never drop a tool.
    expect(Object.keys(simplified)).toContain('WebSearch');
    expect(Object.keys(simplified)).toHaveLength(CORE_PLUS_CONDITIONAL_TASK);
        // Strictly shorter than the full one, not an echo of it.
    expect((simplified.WebSearch.description as string).length).toBeLessThan(200);
    expect((simplified.WebSearch.description as string).length).toBeLessThan((full.WebSearch.description as string).length);
        // Every core tool must shrink; Bash is the canary.
    expect((simplified.Bash.description as string).length).toBeLessThan((full.Bash.description as string).length);
  });
  it('full profile keeps rich descriptions and all ten tools (plus the conditional Task tool)', () => {
    expect(Object.keys((makeSession({ tools: CORE_TOOLS, profile: CLOUD_DEFAULT }) as any).buildAiTools())).toHaveLength(CORE_PLUS_CONDITIONAL_TASK);
  });
});
