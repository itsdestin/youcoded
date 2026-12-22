// WHY (launch speed, 2026-12-01): the `ai` package (~80 ms on a PC, more on the phone) used to load
// at every app start through this file. It now loads the first time a chat turn needs it and is
// kept. A plain require() (not import()) because the call sites below include synchronous ones.
export type AiSdk = typeof import('ai');
let aiSdk: AiSdk | undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- deferred load, see WHY above
export const ai = (): AiSdk => (aiSdk ??= require('ai') as AiSdk);
