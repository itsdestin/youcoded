import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { execFileSync } from 'child_process';

const DESKTOP = path.resolve(__dirname, '../..');
const MODULE = path.join(DESKTOP, 'dist/main/harness/eval/reasoning-live.js');
const requireCjs = createRequire(import.meta.url);

/** A three-model catalog in OpenRouter's shape: enough for every test to resolve its model, no network. */
export function fixtureCatalog(): string {
  const row = (id: string, prompt: string, completion: string, maxOut: number, reasoning: object) => ({
    id, name: id, context_length: 1_000_000, pricing: { prompt, completion }, top_provider: { max_completion_tokens: maxOut },
    architecture: { input_modalities: ['text'] }, supported_parameters: ['tools'], reasoning,
  });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reasoning-live-catalog-')), 'models.json');
  fs.writeFileSync(file, JSON.stringify({ data: [
    row('~deepseek/deepseek-flash-latest', '0.000000034', '0.0000006', 943_718, { mandatory: false, default_enabled: true, supported_efforts: ['max', 'high', 'low', 'none'], default_effort: 'high' }),
    row('anthropic/claude-haiku-5.5', '0.0000001', '0.0000005', 128_000, { mandatory: false, supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'], default_effort: 'medium' }),
    row('anthropic/claude-opus-5.5', '0.000004', '0.00002', 128_000, { mandatory: true, supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low'], default_effort: 'high' }),
  ] }));
  return file;
}

export function ensureBuilt(): void {
  if (fs.existsSync(MODULE)) return;
  // The same on-demand build the evaluator's tests use: dist/ is gitignored, so CI never has it.
  execFileSync(process.execPath, [requireCjs.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: DESKTOP, stdio: 'pipe' });
}

