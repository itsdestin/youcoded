// "Is this the same project?" — one card for both places it is asked: a copy that would land on a folder, and two copies whose histories do not match.
import { Button, ErrorState } from '../ui';
import { OneJobCard, OneJobText } from '../ui/OneJobCard';
import { sameProjectWords as W } from './mesh-words';

export function SameProjectCard({ name, device, copying, busy, onYes, onNo, error }: { name: string; device: string; /** a copy is about to be made (else both copies are already there, and nothing is renamed) */ copying: boolean; busy: boolean; onYes: () => void; onNo: () => void; error?: React.ComponentProps<typeof ErrorState> }) {
  return (
    <OneJobCard actions={(<>
      <Button variant="primary" onClick={onYes} disabled={busy}>{W.yes}</Button>
      <Button variant="secondary" onClick={onNo} disabled={busy}>{W.no}</Button>
    </>)}>
      <OneJobText>
        <p>{W.has(name, device)}</p>
        <p>{W.combined}{copying && ` ${W.apart(name, device)}`}</p>
      </OneJobText>
      {error && <ErrorState {...error} />}
    </OneJobCard>
  );
}
