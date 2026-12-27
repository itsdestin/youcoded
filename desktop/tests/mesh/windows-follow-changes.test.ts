// The screens that read the mesh once must be told when it changes. Source-level pins (the poke itself is main-process wiring that needs a whole app to run; the rig run proved it end to end).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (p: string): string => fs.readFileSync(path.join(__dirname, '../../src', p), 'utf8');

describe('windows follow mesh changes', () => {
  it('every roster change, including one this device made itself, pokes the open windows', () => {
    const src = read('main/mesh/boot-hook.ts');
    expect(src).toMatch(/tell = \(\) => \{ pokeAll\(\);/);
    expect(src).toMatch(/onChatsChange: \(\) => tellChats\?\.\(\)/);
  });
  it('the Resume list, the device chip and the Settings row all ask again when poked', () => {
    // (the open list asks again when poked, and remembers a poke that came while hidden)
    expect(read('renderer/components/ResumeBrowser.tsx')).toMatch(/onNoticesChanged\?\.\(\(\) => \{\s*if \(document\.hidden\) \{ pending = true; return; \}\s*refreshMeshFacts\(\);/);
    expect(read('renderer/components/mesh/watched-fact.ts')).toMatch(/onNoticesChanged\?\.\(ask\)/);
    expect(read('renderer/components/mesh/DevicesFlow.tsx')).toMatch(/onNoticesChanged\?\.\(\(\) => \{ void refresh\(\); \}\)/);
  });
  it('a device told it was removed pokes its own windows too, so its Devices row stops saying it is paired', () => {
    const src = read('main/mesh/service-devices.ts');
    expect(src).toMatch(/log\('removed-from-set'\); this\.mesh\.o\.onRosterChange\?\.\(\)/);
    expect(src).toMatch(/log\('removed-statement-verified'\);\s*\n\s*this\.mesh\.o\.onRosterChange\?\.\(\)/);
  });
  it('a device coming on or going off pokes the open windows (Devices list, chip, Resume rows)', () => {
    expect(read('main/mesh/service-devices.ts')).toMatch(/this\.isMember\(p\.device\)\) this\.mesh\.o\.onPresenceChange\?\.\(\)/);
    expect(read('main/mesh/boot-hook.ts')).toMatch(/onPresenceChange: \(\) => tellPresence\?\.\(\)/);
  });
  it('the service says when a chat\'s host may have changed', () => {
    expect(read('main/mesh/service-chats.ts')).toMatch(/this\.mesh\.o\.onChatsChange\?\.\(\);\s*\n\s*const dec = await hc\.decision/);
  });
});
