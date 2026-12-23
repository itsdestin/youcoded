import type { ModelChoice } from '../model/ModelPicker';

export interface NamingPreferences { mode: 'off' | 'basic' | 'ai'; model: ModelChoice | null }
export interface NamingApi {
  /**
   * Unset on desktop. The remote shim sets false until its probe answers, and stays false for a
   * host with no naming backend.
   */
  available?: boolean;
  get(): Promise<NamingPreferences>;
  set(value: NamingPreferences): Promise<void>;
  title(id: string, fallback: string): Promise<{ title: string; manual: boolean }>;
  rename(id: string, title: string): Promise<void>;
}
// Own-property check: the bridge has a callable catch-all. Undefined hides every naming
// control.
export function namingApi(): NamingApi | undefined {
  if (!Object.prototype.hasOwnProperty.call(window.claude, 'sessionNaming')) return undefined;
  const api = (window.claude as unknown as { sessionNaming: NamingApi }).sessionNaming;
  return api.available === false ? undefined : api;
}
