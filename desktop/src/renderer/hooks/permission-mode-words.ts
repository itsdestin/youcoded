import type { PermissionMode } from '../../shared/types';
import type { NativePermissionMode } from '../../shared/permission-types';

/** What a mode means, said for a moment after a press switches to it. Names match the chip and Settings' explainer. */
export const PERMISSION_MODE_MEANING: Record<PermissionMode | NativePermissionMode, string> = {
  normal: 'Normal: asks before changing files or running commands',
  'auto-accept': 'Accept changes: changes files without asking, still asks before most commands',
  plan: 'Plan mode: reads and plans only, changes nothing until you approve',
  auto: 'Auto mode: Claude decides what is safe to do without asking',
  bypass: 'Skip permissions: nothing asks before it runs',
  ask: 'Ask first: asks before changing files or running commands',
  'auto-edit': 'Auto edit: changes files without asking, still asks before most commands',
  'full-auto': 'Full auto: works without asking, except before a few risky things like deleting files',
};
