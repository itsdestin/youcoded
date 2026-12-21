// session-model-update.ts — writing a switched model onto the chat it was switched in.
//
// WHY its own module (review R2-1, 2026-12-21): a model switch can answer after the person moved to another chat. The answer names its
// chat, and the handler here has no way to read the chat on screen at all, so the model can only ever land on the chat it was made in.
// Kept out of App so a test can drive it behind the real model popup.
import type { Dispatch, SetStateAction } from 'react';

/** The session list with `sessionId`'s model set to `model`; every other chat is left as it was. */
export function withSessionModel<S extends { id: string }>(sessions: S[], sessionId: string, model: string): S[] {
  return sessions.map((s) => (s.id === sessionId ? { ...s, model } : s));
}

/** The model popup's onNativeModelChanged: writes the switched model onto the chat the answer names. */
export function nativeModelChangedHandler<S extends { id: string }>(setSessions: Dispatch<SetStateAction<S[]>>) {
  return (modelId: string, sessionId: string) => setSessions((prev) => withSessionModel(prev, sessionId, modelId));
}
