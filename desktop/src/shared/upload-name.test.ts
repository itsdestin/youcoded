import { expect, it } from 'vitest';
import { isUploadedFile, originalFileName } from './upload-name';

it('gives a phone attachment its own name back, and leaves every other file alone', () => {
  expect(originalFileName('/tmp/claude-desktop-uploads/1797985657741-IMG 4.png')).toBe('IMG 4.png');
  expect(originalFileName('C:\\Temp\\claude-desktop-uploads\\1797985657741-a.png')).toBe('a.png');
  expect(originalFileName('/home/me/1797985657741-a.png')).toBe('1797985657741-a.png');
  expect(isUploadedFile('/home/me/a.png')).toBe(false);
});
