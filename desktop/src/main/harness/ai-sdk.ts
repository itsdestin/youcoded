// The `ai` package loads on the first turn, not at app start. require(), because some callers are synchronous.
export type AiSdk = typeof import('ai');
let aiSdk: AiSdk | undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
export const ai = (): AiSdk => (aiSdk ??= require('ai') as AiSdk);
