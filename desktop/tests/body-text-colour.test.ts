// Popups are drawn into <body>, outside the app shell: without a colour there, their plain text is black on a dark theme.
import { it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

it('<body> takes the theme\'s text colour', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles/globals.css'), 'utf8');
  expect(css).toMatch(/^body \{\s*color: var\(--fg\);\s*\}/m);
});
