// desktop/tests/menu-row-reachability.test.ts
import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { RENDERER, readStripped } from './helpers/guard-scope';

// The shape bans live in ast-grep (scripts/ast-grep/rules/shortcuts-dialog-keeps-*). Kept here: an EXACT count of a
// marker attribute, which ast-grep cannot express. readStripped also normalises CRLF.
const modelPicker = readStripped(join(RENDERER, 'components', 'model', 'ModelPicker.tsx'));

describe('reference lists stay reachable', () => {
  it('the model filter portal remains inside its session-menu host', () => {
    // Both ModelPicker portals need this marker: its filter panel is a sibling
    // of the main picker panel in document.body, not a descendant of it.
    expect(modelPicker.match(/data-model-picker-portal=""/g)).toHaveLength(2);
  });
});
