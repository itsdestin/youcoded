import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// WHY: Enter that confirms an IME word (Japanese/Chinese/Korean) must not submit
// or save the box early. Each handler below must ignore Enter while composing.
const base = path.join(__dirname, '../src/renderer/components');
const files = [
  'PlanApprovalCard.tsx', 'specialists/SpecialistActions.tsx', 'SessionDrawer.tsx',
  'project-view/ProjectHero.tsx', 'HandlePrompt.tsx', 'ImportProjectModal.tsx',
  'ProvidersSection.tsx', 'ModelProviderBlocks.tsx', 'LocalModelsSection.tsx', 'LocalModelBrowser.tsx', 'LocalModelRow.tsx', 'LocalModelSettingsDialog.tsx', 'EngineCard.tsx',
];
describe('IME Enter guard', () => {
  for (const f of files) {
    it(f, () => {
      const lines = fs.readFileSync(path.join(base, f), 'utf8').split('\n');
      const bad = lines.map((l, i) => [l, i + 1] as const).filter(([l]) =>
        /e\.key === 'Enter'(?! \|\| e\.key === ' ')/.test(l) && !l.includes('isComposing'));
      expect(bad.map(b => b[1])).toEqual([]);
    });
  }
});
