/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont One-job popup
 * @picture dont/one-job-popup
 * @mistake The grey words sit above the text box, and the box and buttons sit bare on the popup.
 * @said “again, the ggrey subtext should be below the text box in each for consistency” (popup-cards-3#B-1; he chose one card holding everything on popup-cards-1#PC-1)
 * @copy template/one-job-popup
 */
import { Button, Dialog, OneJobHint, OneJobLabel, TextInput } from '../../../components/ui';

export function DontOneJobPopup({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Rename page" screen="dont/one-job-popup">
      <OneJobHint>The page keeps everything saved in it.</OneJobHint>
      <div>
        <OneJobLabel htmlFor="dont-page-name">Page name</OneJobLabel>
        <TextInput id="dont-page-name" defaultValue="Trip budget" className="w-full" />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={onClose}>Save</Button>
      </div>
    </Dialog>
  );
}
