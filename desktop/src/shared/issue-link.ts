// The text and address of a GitHub issue. Shared because a browser or paired phone, which the computer
// refuses ticket sending, opens the same prefilled page itself.
import type { DevIssueKind } from './types';

export interface BuildIssueBodyArgs {
  kind: DevIssueKind;
  summary: string;
  description: string;
  /** Absent where logs cannot be read at all (a browser): then there is no Logs section. */
  log?: string;
  version: string;
  platform: 'desktop' | 'android' | 'ios' | 'browser';
  os: string;
}

/** The issue body. `log` ships as passed: the renderer must preview it for editing. */
export function buildIssueBody(args: BuildIssueBodyArgs): string {
  const header = [
    args.summary.trim(),
    '',
    '---',
    '**User description:**',
    args.description.trim(),
    '',
    `**Environment:** YouCoded v${args.version} · ${args.platform} · ${args.os}`,
  ].join('\n');

  if (args.kind === 'feature' || args.log === undefined) return header;

  return [
    header,
    '',
    '**Logs:**',
    '<details><summary>desktop.log</summary>',
    '',
    '```',
    args.log,
    '```',
    '',
    '</details>',
  ].join('\n');
}

const URL_CAP_BYTES = 7500; // leave headroom under GitHub's ~8KB practical cap
const REPO_ISSUES_BASE = 'https://github.com/itsdestin/youcoded/issues/new';

export interface BuildPrefillUrlArgs {
  title: string;
  body: string;
  label: 'bug' | 'enhancement';
}

/** Prefilled "new issue" URL. Over the cap, the body is cut and marked `[truncated]`. */
export function buildPrefillUrl(args: BuildPrefillUrlArgs): string {
  const build = (body: string) => {
    const params = new URLSearchParams({
      title: args.title,
      body,
      labels: args.label,
    });
    return `${REPO_ISSUES_BASE}?${params.toString()}`;
  };

  let url = build(args.body);
  if (url.length <= URL_CAP_BYTES) return url;

  let body = args.body;
  while (url.length > URL_CAP_BYTES && body.length > 100) {
    body = body.slice(0, Math.floor(body.length * 0.8));
    url = build(`${body}\n\n[truncated]`);
  }

  // A very long title can still exceed the cap.
  if (url.length > URL_CAP_BYTES) {
    const safeTitle = args.title.length > 200
      ? `${args.title.slice(0, 200)}…`
      : args.title;
    const params = new URLSearchParams({
      title: safeTitle,
      body: '[body omitted — title was too long to fit URL cap]\n\n[truncated]',
      labels: args.label,
    });
    url = `${REPO_ISSUES_BASE}?${params.toString()}`;
  }

  return url;
}
