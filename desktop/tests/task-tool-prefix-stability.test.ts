// The Task tool's definition sits at the front of every request, so a changed byte re-bills
// the whole conversation. A roster reload with no change must render byte-identically (and
// a real change must not). Tool-set ORDER is not covered here.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { asSchema } from 'ai';
import { NativeHome } from '../src/main/native-home';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { createTaskTool } from '../src/main/harness/tools/task';

function personalFile(id: string): string {
  return `---\ndescription: Specialist ${id}.\nid: ${id}\n---\nDo ${id} things.\n`;
}

/** Everything about the tool a provider serializes into the request. */
function wireBytes(catalog: SpecialistCatalog, cwd: string): string {
  const tool = createTaskTool(catalog.roster(cwd), cwd);   // both args, as syncTaskTool passes them
  return JSON.stringify({
    description: tool.description,
    shortDescription: tool.shortDescription,
    schema: asSchema(tool.inputSchema).jsonSchema,
  });
}

describe('Task tool — prefix stability across catalog reloads', () => {
  let homeRoot: string; let claudeUserDir: string; let cwd: string;
  beforeEach(() => {
    homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-taskpin-home-'));
    claudeUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-taskpin-ccuser-'));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-taskpin-cwd-'));
    const personalDir = path.join(homeRoot, '.youcoded', 'specialists');
    fs.mkdirSync(personalDir, { recursive: true });
    // Written out of alphabetical order on purpose: the roster must not depend
    // on directory enumeration order.
    fs.writeFileSync(path.join(personalDir, 'zeta-helper.md'), personalFile('zeta-helper'));
    fs.writeFileSync(path.join(personalDir, 'alpha-helper.md'), personalFile('alpha-helper'));
  });
  afterEach(() => {
    for (const d of [homeRoot, claudeUserDir, cwd]) fs.rmSync(d, { recursive: true, force: true });
  });

  it('a reload with no roster change leaves the serialized tool byte-identical', async () => {
    const catalog = new SpecialistCatalog({ home: new NativeHome(homeRoot), claudeUserDir });
    await catalog.ensureFresh(cwd);
    const before = wireBytes(catalog, cwd);
    expect(before).toContain('alpha-helper');
    expect(before).toContain('zeta-helper');
    // What Settings' Refresh and every hire-card mount do mid-session.
    await catalog.reload(cwd);
    await catalog.reload(cwd);
    expect(wireBytes(catalog, cwd)).toBe(before);
  });

  it('a real roster change DOES change the bytes — so the assertion above is not vacuous', async () => {
    const catalog = new SpecialistCatalog({ home: new NativeHome(homeRoot), claudeUserDir });
    await catalog.ensureFresh(cwd);
    const before = wireBytes(catalog, cwd);
    fs.writeFileSync(path.join(homeRoot, '.youcoded', 'specialists', 'new-hire.md'), personalFile('new-hire'));
    await catalog.reload(cwd);
    const after = wireBytes(catalog, cwd);
    expect(after).not.toBe(before);
    expect(after).toContain('new-hire');
  });
});
