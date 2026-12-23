// "Pat wants to play!" with Decline and Accept. The arcade shell owns the answer, because Accept has
// to join through the room client of the game challenged to, whichever screen it is pressed on.

import { Button, Callout } from '../ui';

interface Props {
  from: { name: string; handle: string | null };
  onAnswer: (accept: boolean) => void;
}

export default function ChallengeNotice({ from, onAnswer }: Props) {
  return (
    // Buttons stay under the words, each half-width: the pane can be narrow.
    <Callout>
      <p className="text-sm text-fg mb-2">
        <span className="font-medium text-fg">{from.name}</span>
        {from.handle && <span className="text-fg-muted text-xs ml-1">@{from.handle}</span>}
        <span> wants to play!</span>
      </p>
      {/* Decline first, the filled Accept on the right (decisions "Button arrangement by width"). */}
      <div className="flex gap-2" data-parts-agree="challenge buttons">
        <Button variant="secondary" size="md" onClick={() => onAnswer(false)} className="flex-1">Decline</Button>
        <Button variant="primary" size="md" onClick={() => onAnswer(true)} className="flex-1">Accept</Button>
      </div>
    </Callout>
  );
}
