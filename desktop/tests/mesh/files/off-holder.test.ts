// Which device a waiting file names (files/off-holder.ts).
import { describe, expect, it } from 'vitest';
import { offHolder } from '../../../src/main/mesh/files/off-holder';

const desk = { id: 'd1', name: 'Desktop' };
const laptop = { id: 'd2', name: 'Laptop' };
const nobody = async (): Promise<string | null> => null;
const never = () => 0;

describe('who a waiting file waits for', () => {
  it('names the only other device when it is off', async () => {
    expect(await offHolder([desk], [], nobody, never)).toBe('Desktop');
    expect(await offHolder([desk], ['d1'], nobody, never)).toBeNull();
  });

  it('with several, names the one that saved this version, only while it is off', async () => {
    const saved = async () => 'Laptop';
    expect(await offHolder([desk, laptop], [], saved, never)).toBe('Laptop');
    expect(await offHolder([desk, laptop], ['d2'], saved, never)).toBeNull();
  });

  it('with several and no known saver, names nobody', async () => {
    expect(await offHolder([desk, laptop], [], nobody, never)).toBeNull();
    expect(await offHolder([desk, laptop], [], async () => 'Renamed since', never)).toBeNull();
  });

  it('of two devices with the saver’s name, takes the one seen last', async () => {
    const asked: string[] = [];
    const twins = [{ id: 'a', name: 'Phone' }, { id: 'b', name: 'Phone' }, desk];
    await offHolder(twins, [], async () => 'Phone', (id) => { asked.push(id); return id === 'b' ? 2 : 1; });
    expect(asked.sort()).toEqual(['a', 'b']);
    expect(await offHolder(twins, ['b'], async () => 'Phone', never)).toBe('Phone');
  });
});
