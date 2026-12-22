// The `ai` package loads on the first turn, not at app start. require(), because some callers are synchronous.
export type AiSdk = typeof import('ai');
let aiSdk: AiSdk | undefined;
export const ai = (): AiSdk => {
  if (!aiSdk) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
    aiSdk = require('ai') as AiSdk;
    checkEachMessageOnce(aiSdk);
  }
  return aiSdk;
};

/** The library checks every past message against its schema twice before every request, so a long chat
 *  spent most of its engine time (on the app's main thread) re-checking history. A message object that
 *  passed once is not checked again. The check only accepts or rejects: the request uses the original
 *  messages, not the checker's copy. It leans on a zod internal (`_zod.run`);
 *  tests/ai-sdk-message-check.test.ts fails if an upgrade stops using it. */
function checkEachMessageOnce(sdk: AiSdk): void {
  const inner = (sdk.modelMessageSchema as unknown as { _zod?: { run?: (payload: any, ctx: any) => any } })?._zod;
  const run = inner?.run;
  if (!inner || !run) return;
  const passed = new WeakSet<object>();
  inner.run = (payload, ctx) => {
    const message: unknown = payload.value;
    const isObject = typeof message === 'object' && message !== null;
    if (isObject && passed.has(message)) return payload;
    const remember = (result: { issues: unknown[] }) => {
      if (isObject && result.issues.length === 0) passed.add(message);
      return result;
    };
    const result = run(payload, ctx);
    return result instanceof Promise ? result.then(remember) : remember(result);
  };
}
