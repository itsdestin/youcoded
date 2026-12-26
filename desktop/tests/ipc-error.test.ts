import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { plainMessage } from '../src/renderer/utils/ipc-error';

// The user-visible property: whatever main or the engine actually SAID reaches
// the screen, and none of the transport's machinery does.
describe('plainMessage', () => {
  it('strips the Electron wrapper and keeps the engine’s own line verbatim', () => {
    const raw = new Error(
      "Error invoking remote method 'models:set-settings': Error: error: invalid argument: --gpu-layers 99x",
    );
    // Verbatim matters: only the binary knows which option it refused, so the
    // dialog must not paraphrase it (design §J).
    expect(plainMessage(raw)).toBe('error: invalid argument: --gpu-layers 99x');
  });

  it('turns the remote/phone rejection into a sentence, not a channel name', () => {
    const models = plainMessage(new Error('remote-unsupported: models:settings'));
    const engine = plainMessage(new Error('remote-unsupported: engine:prereqs'));
    // WHY: each channel gets its own named feature, and no channel name leaks through.
    expect(models).not.toContain('models:settings');
    expect(engine).not.toContain('engine:prereqs');
    expect(models).not.toBe(engine);
  });

  it('leaves an already-plain message alone', () => {
    const plain = 'Context length must be at least 1024 tokens.';
    expect(plainMessage(new Error(plain))).toBe(plain);
  });

  it('uses the caller’s fallback when the failure said nothing', () => {
    // Never guess a cause: a failure with no message gets the caller's own
    // non-committal line, not an invented one (docs/error-message-standards.md).
    expect(plainMessage(new Error(''), 'Could not save.')).toBe('Could not save.');
    expect(plainMessage(undefined, 'Could not save.')).toBe('Could not save.');
    expect(plainMessage({}, 'Could not save.')).toBe('Could not save.');
  });
});

// The rule is property-shaped, not one idiom: no `.message` of a caught error reaches the screen unstripped, in any
// spelling or variable name.
describe('no bridge failure reaches the screen wearing its wrapper', () => {
  const files = [
    'src/renderer/components/EngineCard.tsx',
    'src/renderer/components/LocalModelBrowser.tsx',
    'src/renderer/components/LocalModelsSection.tsx',
    'src/renderer/components/LocalModelRow.tsx',
    'src/renderer/components/LocalModelSettingsDialog.tsx',
    'src/renderer/components/RuntimeBinding.tsx',
    'src/renderer/components/ProvidersSection.tsx',
  ];

    /** Every `catch (…) { … }` body, by brace matching. Braces in string and template literals are skipped: a `}` in a
     *  string would truncate the block and hide the rest, which reads as a pass. */
  function catchBodies(src: string): Array<{ line: number; binding: string; body: string }> {
    const out: Array<{ line: number; binding: string; body: string }> = [];
    const re = /\bcatch\s*(\([^)]*\))?\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      let depth = 1;
      let i = m.index + m[0].length;
      let quote: string | null = null;
      for (; i < src.length && depth > 0; i++) {
        const c = src[i];
        if (quote) {
          if (c === '\\') i++;
          else if (c === quote) quote = null;
          continue;
        }
        // WHY comments are skipped: an apostrophe inside one opens a "string" that swallows the closing braces.
        if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
          const end = src.indexOf(src[i + 1] === '/' ? '\n' : '*/', i + 2);
          i = end < 0 ? src.length : src[i + 1] === '/' ? end : end + 1;
        } else if (c === '"' || c === "'" || c === '`') quote = c;
        else if (c === '{') depth++;
        else if (c === '}') depth--;
      }
      out.push({
        line: src.slice(0, m.index).split('\n').length,
        binding: m[1] ?? '',
        body: src.slice(m.index + m[0].length, i - 1),
      });
    }
    return out;
  }

  // Sanity: a scan that matched nothing would pass vacuously forever.
  it('the catch scan actually finds catch blocks', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', files[1]), 'utf8');
    expect(catchBodies(src).length).toBeGreaterThan(3);
    expect(catchBodies("try { a(); } catch (e) { show(e.message); }")[0].body).toContain('e.message');
    // The hole the quote-skipping closes: without it the block ends at the `}`
    // inside the string and `e.message` after it is never scanned.
    expect(catchBodies("try { a(); } catch (e) { t('a } b'); show(e.message); }")[0].body)
      .toContain('e.message');
    expect(catchBodies("try { a(); } catch (e) { f(); /* the key's error */ } show(res.message);")[0].body).not.toContain('res.message');
  });

  it('no catch block in these files reads a caught error\u2019s message directly', () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      for (const { line, binding, body } of catchBodies(src)) {
        // `catch ({ message }: any)` reads the message with no `.message`
        // anywhere in the body, so the body rule alone never sees it.
        if (/\{[^}]*\bmessage\b/.test(binding)) { offenders.push(`${f}:${line} (destructured)`); continue; }
        // Comments explain WHY plainMessage is used and legitimately say
        // "e.message"; only code counts.
        const code = body.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
        if (/\.message\b/.test(code)) offenders.push(`${f}:${line}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
