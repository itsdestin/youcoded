// Chat card for a failed compact / clear: the app's ErrorState, words from notice-words, the
// computer's reason only under Details.
import React from 'react';
import { ErrorState } from './ui/states';
import { controlFailureWords } from '../utils/notice-words';
import type { ControlFailureOp, ControlFailureWhy } from '../state/chat-types';

interface Props {
  op: ControlFailureOp;
  why?: ControlFailureWhy;
  detail?: string;
  /** True when the retry worked. */
  onTryAgain: () => Promise<boolean>;
}

function ControlFailureCard({ op, why, detail, onTryAgain }: Props) {
  // A second press would start a second compaction.
  const [busy, setBusy] = React.useState(false);
  const mounted = React.useRef(true);
  React.useEffect(() => () => { mounted.current = false; }, []);
  return (
    <div className="px-4 py-1" data-control-failure={op}>
      <ErrorState
        variant="block"
        message={controlFailureWords(op, why)}
        details={detail}
        busy={busy}
        onRetry={() => { setBusy(true); void onTryAgain().finally(() => { if (mounted.current) setBusy(false); }); }}
      />
    </div>
  );
}

export default React.memo(ControlFailureCard);
