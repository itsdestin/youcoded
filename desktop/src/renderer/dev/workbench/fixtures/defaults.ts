// Shape is fixed by the typed `defaults.get()` contract in useIpc.ts.
export interface MockDefaults {
  skipPermissions: boolean;
  model: string;
  projectFolder: string;
  // "Start on" is absent on purpose: an install that only set the Claude alias, so the fallback renders.
  startModel?: import('../../../components/model/ModelPicker').ModelChoice;
}

export function defaults(): MockDefaults {
  return {
    skipPermissions: false,
    // An ALIAS, never a raw model id (main seeds 'sonnet'); surfaces show it to the user.
    model: 'sonnet',
    projectFolder: '/home/you/code/youcoded',
  };
}
