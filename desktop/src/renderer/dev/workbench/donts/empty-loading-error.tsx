/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Empty, loading and full-screen error
 * @picture dont/empty-loading-error
 * @mistake Nothing on the screen loaded, and only a small box at the top says so.
 * @said “i think we need better full-screen error states for when nothing on the page loads at all” (gt-r1#B-3)
 * @copy template/screen-error
 */
import { ErrorState } from '../../../components/ui';

export function DontScreenError() {
  return <div className="p-4"><ErrorState message="Your notes couldn’t be loaded." onRetry={() => {}} /></div>;
}
