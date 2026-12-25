/**
 * DO NOT COPY. A mistake Destin corrected.
 * @dont Button rows
 * @picture dont/button-rows
 * @mistake A filled button alone at the bottom left.
 * @said “a dark button/switch/selection should NEVER be on the bottom left. left-aligned buttons are broken buttons in my perspective” (settings-anatomy#SA-1)
 * @copy template/button-rows
 */
import { Button, CARD_LEVEL_1 } from '../../../components/ui';

export function DontButtonRows() {
  return (
    <>
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-xs text-fg-2">Sync is off for this project.</p>
        <Button size="sm">Enable sync</Button>
      </div>
      <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
        <p className="text-xs text-fg-2">YouCoded 1.4 is ready to install.</p>
        <div className="flex gap-2">
          <Button>Install update</Button>
          <Button variant="secondary">Not now</Button>
        </div>
      </div>
    </>
  );
}
