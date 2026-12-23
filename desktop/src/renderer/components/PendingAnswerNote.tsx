import { useEffect, useState } from 'react';

/** A phone's permission answer not yet confirmed by the computer. Drawn after a short delay so
 *  quick confirmations never flash it. */
export default function PendingAnswerNote() {
  const [late, setLate] = useState(false);
  useEffect(() => { const t = setTimeout(() => setLate(true), 700); return () => clearTimeout(t); }, []);
  if (!late) return null;
  return <div className="px-3 pb-2 text-xs text-fg-dim" data-testid="tool-card-answer-pending">Waiting for your computer to confirm your answer</div>;
}
