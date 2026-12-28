// The ONE marker for a test that cannot run on Windows. Use it only where Windows has no such thing (an AppImage, a named pipe, permissions that stop reading,
// removing a file a program holds locked); say which beside the test.
import { it } from 'vitest';

export const onWindows = process.platform === 'win32';
export const itNotOnWindows = it.skipIf(onWindows);
