// A skill written straight into ~/.claude/skills: listed without a restart, and really removable.
import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = vi.hoisted(() => {
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'own-skills-'));
  process.env.HOME = process.env.USERPROFILE = dir;
  return dir as string;
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
import { LocalSkillProvider } from '../src/main/skill-provider';

const skillDir = path.join(home, '.claude', 'skills', 'recipe-card');
const listed = async (p: LocalSkillProvider) => (await p.getInstalled()).some((s) => s.id === 'recipe-card');

describe('the person\'s own skills', () => {
  it('appears as soon as it is written, and uninstall moves its folder to the trash', async () => {
    expect(os.homedir()).toBe(home);
    const p = new LocalSkillProvider();
    vi.spyOn((p as any).offSwitch, 'waitForLaunchCheck').mockResolvedValue(undefined);
    expect(await listed(p)).toBe(false);

    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: recipe-card\ndescription: Write a recipe card\n---\nDo it.\n');
    expect(await listed(p)).toBe(true);

    // Nothing that can move it to the trash: say so, and keep the file.
    expect((await p.uninstall('recipe-card')).failed).toBeTruthy();
    expect(fs.existsSync(skillDir)).toBe(true);

    const trash = vi.fn(async (folder: string) => { fs.rmSync(folder, { recursive: true }); });
    expect((await p.uninstall('recipe-card', trash)).failed).toBeUndefined();
    expect(trash).toHaveBeenCalledWith(skillDir);
    expect(await listed(p)).toBe(false);
  });
});
