// The helper card's Retry button sends this as a chat message. Everything from "Original task" on was written by the
// assistant, so Full auto's automatic check must not read it as the person's words. Built and cut here so the two
// cannot drift apart.

const TASK_MARK = ' Original task: ';
const RETRY_HEAD = /^Try the [^\n]*? specialist again using the [^\n]*? specialist model\./;

export function specialistRetryMessage(o: { agent: string; tier: string; description: string; workDir?: string; prompt: string }): string {
  return `Try the ${o.agent} specialist again using the ${o.tier} specialist model.${TASK_MARK}${o.description}. Work folder: ${o.workDir || 'the current conversation folder'}. Brief: ${o.prompt}`;
}

/** A sent message without any part the app filled in with the assistant's own text. */
export function typedPart(message: string): string {
  const head = RETRY_HEAD.exec(message)?.[0];
  return head && message.startsWith(TASK_MARK, head.length) ? head : message;
}
