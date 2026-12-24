import { useState } from 'react';
import { announceFailed } from '../utils/announce';
import { copyText } from './context-menu/clipboard';
import { CheckIcon } from './Icons';
import { Button, Tooltip } from './ui';

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(text))) { announceFailed('copy'); return; }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Tooltip text={copied ? 'Copied' : 'Copy'}>
      <Button variant="ghost" size="icon-sm" aria-label={copied ? 'Copied' : 'Copy'} onClick={() => { void copy(); }}>
        {copied ? <CheckIcon className="w-3.5 h-3.5" /> : (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinejoin="round" className="w-3.5 h-3.5" aria-hidden="true"><path d="M9 9h10v10H9zM5 15V5h10" /></svg>
        )}
      </Button>
    </Tooltip>
  );
}
