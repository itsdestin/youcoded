// Antigravity's "model family" and "thinking level" as the app uses them. `model` and `thought_level` are two independent
// ACP config options: a model is a FAMILY ('gemini-4-neon') and the level is its effort.

/** One effort choice, in agy's own words (`name` is shown verbatim: Low, Medium, High, Extra). */
export interface AgyLevel { value: string; name: string }

/** One model family. `levels` is empty when agy offers no thinking level for it (the Orchestrators). */
export interface AgyFamily { id: string; name: string; levels: AgyLevel[] }

/** One of Antigravity's own modes, as it reports them: `name` and `description` are shown word for word. */
export interface AgyMode { value: string; name: string; description?: string }

/**
 * What an Antigravity chat is running on right now, as the chip and popup need it: the current family (with agy's own name), the current
 * level, and the levels the current family offers (empty = no Effort control). Published as the `config` side update.
 */
export interface AgyConfigState {
  family: { id: string; name: string }; level?: AgyLevel; levels: AgyLevel[];
  /** The mode agy says the chat is in, and the ones it offers, in its order (absent = agy reported none). WHY never called a permission
   *  mode: agy's `auto` is not the app's, and code that reads `permissionMode` drops a check on "auto" (cc-outside-comments.ts). */
  mode?: string; modes?: AgyMode[];
}
