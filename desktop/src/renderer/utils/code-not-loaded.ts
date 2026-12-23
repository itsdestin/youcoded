/** Each engine's words for "this piece of the app's code did not load" (Chromium, Firefox, Safari). Both a lazy
 *  component and a browser remember that failure, so only a reload can try again. */
export const CODE_NOT_LOADED = /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;
