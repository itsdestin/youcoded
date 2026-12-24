import { expect, it } from 'vitest';
import { isUploadedFile, originalFileName } from './upload-name';

it('gives a phone attachment its own name back, and leaves every other file alone', () => {
  expect(originalFileName('/tmp/claude-desktop-uploads/1797985657741-IMG 4.png')).toBe('IMG 4.png');
  expect(originalFileName('C:\\Temp\\claude-desktop-uploads\\1797985657741-a.png')).toBe('a.png');
  expect(originalFileName('/home/me/1797985657741-a.png')).toBe('1797985657741-a.png');
  expect(isUploadedFile('/home/me/a.png')).toBe(false);
});

it('knows the folder uploads go to now', async () => {
  // Join guard: the folder moved out of the temp folder while this name rule still looked for the old one.
  const { uploadDir } = await import('../main/upload-store');
  expect(isUploadedFile(`${uploadDir()}/1797985657741-a.png`)).toBe(true);
  expect(originalFileName(`${uploadDir()}/1797985657741-a.png`)).toBe('a.png');
});
