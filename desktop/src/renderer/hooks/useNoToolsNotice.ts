// One plain line above the message box while this chat's model takes no tools (YouCoded's engine only).
import { useEffect } from 'react';
import type { SessionContext } from '../../shared/types';
import { clearChatNotice } from '../state/chat-notice-store';
import { raiseNotice } from '../state/raise-notice';
import { NO_TOOLS_NOTICE } from '../utils/notice-words';

export function useNoToolsNotice(sessionId: string, context: SessionContext | null | undefined): void {
  const noTools = context?.noTools === true;
  const model = context?.modelLabel;
  useEffect(() => {
    if (noTools) raiseNotice(sessionId, 'warn', 'model-no-tools', NO_TOOLS_NOTICE);
    else clearChatNotice(sessionId, 'model-no-tools');
  }, [sessionId, noTools, model]);
}
