/** What the assistant is told when the person says No to a call. The harness writes it; a screen reads it to know the
 *  call never ran (it is saved in the chat's transcript, so keep the words: older chats carry them). */
export const DECLINED_RESULT = 'The user declined this action. Ask what they would like instead, or try a different approach.';

/** Did the person refuse this call? */
export const wasDeclined = (tool: { status: string; error?: string }): boolean =>
  tool.status === 'failed' && !!tool.error?.startsWith(DECLINED_RESULT);
