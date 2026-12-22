import { FIELD_SURFACE } from './field';

/**
 * The two card shapes (decisions.md "Card levels"). LEVEL 1: a first-level card on a page,
 * translucent with a 1px border (without it cards merge into the background). LEVEL 2:
 * anything nested inside, same recipe as a field. `surface-1` lets globals.css re-level a
 * level-1 box nested in another. No full-width divider lines.
 */
export const CARD_LEVEL_1 = 'surface-1 bg-inset/50 border border-edge-card rounded-lg';
export const CARD_LEVEL_2 = FIELD_SURFACE;
