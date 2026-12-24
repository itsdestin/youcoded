// A Stop or a No is the person's choice: the chat must not count it as something that broke, or say the
// refused thing was done.
import { DECLINED_RESULT } from '../src/shared/declined-result';
import { describe, it, expect } from 'vitest';
import { toolOutcome } from '../src/renderer/utils/tool-outcome';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import { specialistFailureText } from '../src/renderer/utils/specialist-failure';
import { CANCELED_TOOL_TEXT, SPECIALIST_STOPPED_TEXT, notRunKind } from '../src/shared/tool-result-words';
import { AGY_NO_ANSWER, AGY_SAID_NO } from '../src/shared/agy-subagent-words';
import type { ToolCallState } from '../src/shared/types';

const card = (toolName: string, error?: string, input: Record<string, unknown> = {}): ToolCallState => ({
  toolUseId: `${toolName}-${error ?? 'ok'}`, toolName, input, status: error ? 'failed' : 'complete', ...(error ? { error } : {}),
} as ToolCallState);

describe('how a stopped or refused call reads', () => {
  it('is its own outcome, not a failure', () => {
    expect(toolOutcome(card('Task', CANCELED_TOOL_TEXT))).toBe('stopped');
    expect(toolOutcome(card('Bash', 'Canceled: the user interrupted this operation.\n'))).toBe('stopped');
    expect(toolOutcome(card('Bash', DECLINED_RESULT))).toBe('refused');
    expect(toolOutcome(card('Bash', "The user doesn't want to proceed with this tool use. The tool use was rejected."))).toBe('refused');
    expect(toolOutcome(card('Bash', 'exit code 1'))).toBe('failed');
    expect(notRunKind('No answer came in time, so YouCoded declined this request and Claude moved on.')).toBeNull();
  });

  it("reads a No in every engine's words, including the one a card answered in YouCoded leaves in Claude Code", () => {
    for (const words of ['Permission denied by PermissionRequest hook', AGY_SAID_NO, 'The person said no. Carry on without it.']) {
      expect(toolOutcome(card('Bash', words))).toBe('refused');
    }
    expect(notRunKind(AGY_NO_ANSWER)).toBeNull();
  });

  it('a specialist the person stopped is stopped, not failed', () => {
    expect(notRunKind(`The Explorer specialist failed: ${SPECIALIST_STOPPED_TEXT} (specialist session x).`)).toBe('stopped');
    expect(notRunKind('The Explorer specialist failed: the model is not available.')).toBeNull();
  });

  it('a refused command is not called run, on its card or in the group line', () => {
    const refused = card('Bash', DECLINED_RESULT, { command: 'rm -r old' });
    expect(friendlyToolDisplay(refused).label).toBe("Didn't run a command");
    expect(buildToolGroupHeadline([refused, { ...refused, toolUseId: 'b' }])).toBe("Didn't run 2 commands");
    expect(buildToolGroupHeadline([card('Bash'), refused])).toBe('Ran a command');
  });

  it('a command that failed still says it ran', () => {
    const failed = card('Bash', 'exit code 1');
    expect(friendlyToolDisplay(failed).label).toBe('Ran a command');
    expect(buildToolGroupHeadline([failed, { ...failed, toolUseId: 'b' }])).toBe('Ran 2 commands');
  });

  it('a hire stopped before any helper existed does not read as brought in', () => {
    const hire = card('Task', CANCELED_TOOL_TEXT, { agent: 'explorer', description: 'Check a source' });
    expect(friendlyToolDisplay(hire).label).toBe("Didn't hire an explorer");
    expect(buildToolGroupHeadline([hire, { ...hire, toolUseId: 'b' }])).toBe("Didn't bring in 2 specialists");
  });
});

describe("a failed helper's report", () => {
  it('shows the reason without the tag or the session codes', () => {
    const id = 'ed4da753-0fa2-46f7-8d1f-f3d47b577331';
    expect(specialistFailureText(`[Background specialist failed] Nova the Researcher (researcher): The model is not available right now (provider error 400) (specialist session ${id}). Partial transcript: specialist session ${id}.`))
      .toBe('The model is not available right now (provider error 400)');
    // With no record of the run, the row has no name of its own, so the report keeps it.
    expect(specialistFailureText(`[Background specialist failed] Kai (explorer): the provider returned 402. Partial transcript: specialist session c9.`, true))
      .toBe('Kai (explorer): the provider returned 402');
    expect(specialistFailureText(`the specialist session ${id} was gone before its work could start.`))
      .toBe('the specialist was gone before its work could start.');
  });

  it('cuts only an id, never the next word of a sentence', () => {
    for (const words of ['the specialist session was no longer live', 'I read the specialist session manager.']) {
      expect(specialistFailureText(words)).toBe(words);
    }
    expect(specialistFailureText('It broke (specialist session acp:ed4da753-0fa2-46f7-8d1f-f3d47b577331)')).toBe('It broke');
  });
});
