// Review 3, finding 8: the Android wall has ONE switch in two languages. They must agree, the Android page build must carry the
// flag the policy needs, and nothing but the one constant may decide the router's exemption.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ANDROID_WALL_PROVEN } from '../../src/shared/android-wall';
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('the Android wall switch', () => {
  it('reads the same in TypeScript and in Kotlin', () => {
    const kt = read('../../../app/src/main/kotlin/com/youcoded/app/ui/WebViewUrlRouter.kt');
    const m = kt.match(/^const val ANDROID_WALL_PROVEN = (true|false)$/m);
    expect(m, 'the Kotlin constant exists').toBeTruthy();
    expect(m![1] === 'true').toBe(ANDROID_WALL_PROVEN);
  });
  it('the router asks that constant before it exempts any address', () => {
    const kt = read('../../../app/src/main/kotlin/com/youcoded/app/ui/WebViewUrlRouter.kt');
    expect(kt).toMatch(/private val wallProven: Boolean = ANDROID_WALL_PROVEN/);
    expect(kt).toMatch(/wallPortNow\(\): Int\? = if \(wallProven\) wallPort\(\) else null/);
    expect(kt.match(/isWallUrl\(url, wallPort\(\)\)/g)).toBeNull();   // no call may skip the gate
  });
  it('only the Android page build is told it is the Android page', () => {
    expect(read('../../../scripts/build-web-ui.sh')).toContain('YC_CSP_ANDROID=1 npm run build:web');
    expect(read('../../vite.config.ts')).toContain("androidWall: process.env.YC_CSP_ANDROID === '1'");
  });
});
