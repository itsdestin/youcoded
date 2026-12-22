// Writing a switched model onto the chat it was switched in.
//
// WHY its own module: a model switch can answer after the person moved to another chat. The answer names its chat, and the
// handler here has no way to read the chat on screen at all. Kept out of App so a test can drive it behind the real popup.
import type { SessionRegistryAction } from './session-registry';

/** The model popup's onNativeModelChanged: writes the switched model onto the chat the answer names. */
export function nativeModelChangedHandler(dispatch: (action: SessionRegistryAction) => void) {
  return (modelId: string, sessionId: string) => dispatch({ type: 'patch', id: sessionId, patch: { model: modelId } });
}
