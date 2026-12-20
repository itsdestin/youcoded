// What the setting list calls this device's own voices: named for the system they come from, so "Apple voices" never shows on a Windows computer.
import { describe, it, expect } from 'vitest';
import { deviceEngineName } from '../src/renderer/components/read-aloud/device-name';

const ua = {
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Mobile Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
};
describe('deviceEngineName', () => {
  it('names the voices for the system they come from', () => {
    expect(deviceEngineName(ua.windows)).toBe('Windows voices');
    expect(deviceEngineName(ua.mac)).toBe('Apple voices');
    expect(deviceEngineName(ua.iphone)).toBe('Apple voices');
    expect(deviceEngineName(ua.android)).toBe('Android voices');
    expect(deviceEngineName(ua.linux)).toBe('System voices');
  });
  it('an Android phone is Android even though its page also says Linux, and anything unknown is "System voices"', () => {
    expect(deviceEngineName(ua.android)).not.toBe('System voices');
    expect(deviceEngineName('')).toBe('System voices');
  });
});
