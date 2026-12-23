// Android shell rules that no JVM unit test can hold (Intent and the manifest need a device), read from the source.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NO_FOLDER_DIR_NAME } from '../src/shared/no-folder';

const app = path.join(__dirname, '..', '..', 'app', 'src', 'main');
const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.kt') ? [path.join(dir, e.name)] : []);

describe('opening the app from the phone itself', () => {
  // MainActivity has no launchMode, so an intent without these flags stacks a second, freshly loading copy on top.
  it('every intent for MainActivity reuses the open one', () => {
    const offenders = sources(path.join(app, 'kotlin')).flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return [...text.matchAll(/Intent\([^()\n]*MainActivity::class\.java\)(\s*\.addFlags\(([^)]*)\))?/g)]
        .filter((m) => !/FLAG_ACTIVITY_SINGLE_TOP/.test(m[2] ?? '') || !/FLAG_ACTIVITY_CLEAR_TOP/.test(m[2] ?? ''))
        .map(() => path.basename(file));
    });
    expect(offenders).toEqual([]);
  });
});

describe('downloading on Android 9', () => {
  // setDestinationInExternalPublicDir throws on API 28 without it, so every download failed there.
  it('declares the storage permission, for API 28 and below only', () => {
    expect(fs.readFileSync(path.join(app, 'AndroidManifest.xml'), 'utf8'))
      .toContain('<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />');
  });
});

describe('the phone\'s "No folder" folder', () => {
  // Kotlin lets files leave from it by name; a rename on one side would refuse every file a new chat makes.
  it('has the same name in Kotlin as in the backend', () => {
    const kotlin = fs.readFileSync(path.join(app, 'kotlin', 'com', 'youcoded', 'app', 'runtime', 'NoFolder.kt'), 'utf8');
    expect(kotlin).toContain(`const val DIR_NAME = "${NO_FOLDER_DIR_NAME}"`);
  });
});
