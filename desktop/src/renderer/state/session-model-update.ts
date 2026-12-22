// Writing a switched model onto the chat it was switched in.
//
// A switch can answer after the person moved chats: the answer names its chat, and this cannot
// read the chat on screen. Separate so a test can drive it.
import type { SessionRegistryAction } from './session-registry';

/** The model popup's onNativeModelChanged: writes the switched model onto the chat the answer names. */
export function nativeModelChangedHandler(dispatch: (action: SessionRegistryAction) => void) {
  return (modelId: string, sessionId: string) => dispatch({ type: 'patch', id: sessionId, patch: { model: modelId } });
}
