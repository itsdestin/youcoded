// @vitest-environment jsdom
// The practice app's Home page, run against its pretend house through a `youcoded.fetch`
// shaped like the app's: status and body, no `ok`.
import { it, expect, vi } from 'vitest';
import { PAGE_KIT_JS } from '../src/renderer/components/pages/page-kit';
import { HOME_PAGE_HTML, createMapleHouse } from '../src/renderer/dev/workbench/fixtures/home-page';

it('draws the house and every control changes it', async () => {
  const house = createMapleHouse();
  document.body.innerHTML = /<body>([\s\S]*?)<script>/.exec(HOME_PAGE_HTML)![1];
  (window as any).youcoded = {
    devices: { hub: 'http://home.demo.invalid:8123' }, onRefresh: () => undefined,
    fetch: async (url: string, options: object = {}) => {
      const answer = house({ url, ...options });
      return answer?.ok ? { status: answer.status, headers: answer.headers, body: answer.body } : Promise.reject(new Error('refused'));
    },
  };
  new Function(PAGE_KIT_JS)(); // the switches flip only with the real kit
  new Function(/<script>([\s\S]*?)<\/script>/.exec(HOME_PAGE_HTML)![1])();
  const el = <T extends HTMLElement>(key: string) => document.querySelector<T>(`[data-key="${key}"]`)!;
  const shows = (check: () => void) => vi.waitFor(check);
  await shows(() => expect(document.querySelectorAll('.room')).toHaveLength(3));

  el('light:shelf').click();
  await shows(() => expect(el('light:shelf').getAttribute('aria-checked')).toBe('true'));
  el('light:reading').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  await shows(() => expect(el('light:reading').closest('.light')!.textContent).toContain('60%'));
  const level = el<HTMLInputElement>('level:shelf');
  level.value = '85';
  level.dispatchEvent(new Event('change', { bubbles: true }));
  await shows(() => expect(document.body.textContent).toContain('85%'));
  el('target:1').click();
  await shows(() => expect(document.querySelector('.temp')!.textContent).toBe('71°'));
  el('mode:Off').click();
  await shows(() => expect(el('mode:Off').getAttribute('aria-pressed')).toBe('true'));
  el('skip:1').click();
  await shows(() => expect(document.body.textContent).toContain('Harbor Lights'));
  el('play:').click();
  await shows(() => expect(el('play:').textContent).toBe('Play'));
  el('scene:All off').click();
  await shows(() => expect(document.querySelectorAll('[aria-checked="true"]')).toHaveLength(0));
});
