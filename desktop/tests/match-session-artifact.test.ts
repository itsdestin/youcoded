import { describe, it, expect } from 'vitest';
import { matchSessionArtifact } from '../src/renderer/components/filepath-match';
import type { ArtifactRecord } from '../src/shared/artifacts/types';

const rec = (o: Partial<ArtifactRecord>): ArtifactRecord => ({
  id: 'x', path: '', kind: 'internal', absolutePath: null, lastModified: '',
  status: 'active' as any, versions: [], comments: [], tags: [], ...o,
});

describe('matchSessionArtifact', () => {
  const root = rec({ id: 'root', path: 'package.json' });
  const sub = rec({ id: 'sub', path: 'app/package.json' });
  const ext = rec({ id: 'ext', kind: 'external', path: 'x.md', absolutePath: '/tmp/x/x.md' });
  const arts = [root, sub, ext];
  const cwd = '/home/u/proj';

  it('does not match a same-named file in another folder', () => {
    expect(matchSessionArtifact(arts, '/home/u/other-repo/package.json', cwd)).toBeUndefined();
  });
  it('matches the project file and nested file exactly', () => {
    expect(matchSessionArtifact(arts, '/home/u/proj/package.json', cwd)?.id).toBe('root');
    expect(matchSessionArtifact(arts, '/home/u/proj/app/package.json', cwd)?.id).toBe('sub');
  });
  it('matches external records by absolute path', () => {
    expect(matchSessionArtifact(arts, '/tmp/x/x.md', cwd)?.id).toBe('ext');
  });
});
