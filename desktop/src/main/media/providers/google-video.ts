// Google video via Gemini Omni on the Interactions API, run in the background.
// WHY Omni and not Veo predictLongRunning (the design's line): https://aistudio.google.com/docs/video says the
// Veo models on the Gemini API were shut down 2026-10-22 and points to gemini-omni-1.2-flash.
// Docs: https://aistudio.google.com/docs/omni (response_format {type:'video', delivery:'uri', aspect_ratio,
// resolution, duration:'8s'}; uri delivery needs store=true; file link ends in :download?alt=media) and
// https://aistudio.google.com/docs/background-execution (background:true -> status in_progress; poll
// GET /v1beta/interactions/{id}; statuses in_progress, requires_action, completed, failed, cancelled; a failed
// job answers HTTP 200 with status 'failed' and diagnostics in `errors`). Omni is not documented as
// running in the background; the generic background flag is used and a rejection comes back as 'unknown'.
import { MediaProviderError } from '../errors';
import { computeVideoCost } from '../catalog';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoStartRequest } from '../types';
import { describeFailure, failureStatus, isTransientStatus, mapGoogleFailure, redact, sendOnce, tryJson, unreadableReply } from './common';
import { downloadToFile } from './download';

const BASE = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const FILE_HOST = 'generativelanguage.googleapis.com';
const headers = (key: string) => ({ 'x-goog-api-key': key, 'Api-Revision': '2026-05-20' });
const describeErrors = (parsed: any, key: string) => redact(parsed?.errors ? `errors: ${JSON.stringify(parsed.errors)}`.slice(0, 600) : `status: ${parsed?.status ?? 'none'}`, key);

export async function startVideo(req: VideoStartRequest): Promise<VideoJob> {
  const { status, text } = await sendOnce(req.fetch ?? fetch, BASE, {
    method: 'POST',
    headers: { ...headers(req.key), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: req.model, input: req.prompt,
      // WHY background + store: the clip takes minutes; background needs a stored interaction (store:false is a 400).
      background: true, store: true,
      // WHY 720p: the pinned price is Omni's 720p rate.
      response_format: { type: 'video', delivery: 'uri', aspect_ratio: req.aspect, resolution: '720p', duration: `${req.durationSec}s` },
    }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);
  const id = status >= 200 && status < 300 && typeof parsed?.id === 'string' && parsed.id && parsed.status !== 'failed' ? parsed.id : null;
  const failed = failureStatus(status, parsed, !!id);
  if (failed !== null) throw mapGoogleFailure(failed, text, parsed, req.key);
  if (!id) {
    if (parsed?.status === 'failed') throw new MediaProviderError('unknown', 'The service reported the video failed.', describeErrors(parsed, req.key));
    throw unreadableReply('video job', parsed && typeof parsed === 'object' ? 'Reply held no job id' : 'Reply was not JSON', text, req.key);
  }
  return { provider: 'google', jobId: id, model: req.model, durationSec: req.durationSec };
}

const jobUrl = (job: VideoJob) => `${BASE}/${encodeURIComponent(job.jobId)}`;

export async function pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> {
  let status: number; let text: string;
  try {
    ({ status, text } = await sendOnce(o.fetch ?? fetch, jobUrl(job), { method: 'GET', headers: headers(o.key), signal: o.signal }, o.key));
  } catch (e) {
    if (e instanceof MediaProviderError) return { state: 'unknown', error: e.serviceDetail }; // free poll: not terminal
    throw e;
  }
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) {
    const detail = describeFailure(status, text, parsed, o.key);
    if (isTransientStatus(status)) return { state: 'unknown', error: detail };
    throw new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, detail);
  }
  switch (parsed?.status) {
    case 'in_progress': return { state: 'running' };
    case 'completed': {
      const c = computeVideoCost(job.model, job.durationSec);
      // WHY computed: the interaction reply carries no dollars.
      return { state: 'completed', ...(c !== undefined ? { costUsd: c, costComputed: true } : {}) };
    }
    case 'failed': return { state: 'failed', error: describeErrors(parsed, o.key) };
    case 'cancelled': return { state: 'cancelled', error: describeErrors(parsed, o.key) };
    default: return { state: 'unknown', error: redact(`Unrecognised reply: ${text.slice(0, 300)}`, o.key) };
  }
}

export async function downloadVideo(job: VideoJob, destPath: string, o: VideoPollOptions): Promise<{ bytes: number }> {
  const f = o.fetch ?? fetch;
  // WHY look the link up again: the file link is only guaranteed in the first reply, but GET returns it for a
  // stored interaction, and not storing it would mean the runner has to persist a second id.
  const { status, text } = await sendOnce(f, jobUrl(job), { method: 'GET', headers: headers(o.key), signal: o.signal }, o.key);
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) throw new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, describeFailure(status, text, parsed, o.key));
  let uri: string | undefined;
  for (const step of Array.isArray(parsed?.steps) ? parsed.steps : []) {
    for (const c of Array.isArray(step?.content) ? step.content : []) if (c?.type === 'video' && typeof c.uri === 'string') uri = c.uri;
  }
  if (!uri) throw new MediaProviderError('unknown', 'The finished video had no download link.', redact(`status: ${parsed?.status ?? 'none'}; reply began: ${text.slice(0, 300)}`, o.key));
  // WHY the host check: the key goes with this request; only Google's own file host may receive it.
  let host = ''; try { const u = new URL(uri); host = u.protocol === 'https:' ? u.hostname : ''; } catch { /* host stays empty */ }
  if (host !== FILE_HOST) throw new MediaProviderError('unknown', 'The video link pointed somewhere unexpected, so it was not downloaded.', redact(`Link host: ${host || 'unparseable'}`, o.key));
  return downloadToFile(f, uri, { 'x-goog-api-key': o.key }, destPath, o.key, o.signal);
}
