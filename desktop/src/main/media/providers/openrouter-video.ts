// OpenRouter video jobs: POST /api/v1/videos (the ONE paid call), GET /api/v1/videos/{id} (free polling),
// GET /api/v1/videos/{id}/content (download).
// Docs: https://openrouter.ai/docs/guides/overview/multimodal/video-generation — submit answers 202 {id, polling_url,
// status}; statuses pending, in_progress, completed, failed, cancelled, expired (the last four are terminal);
// completed polls carry `unsigned_urls` and `usage.cost`; `error` appears on failed/cancelled/expired.
import { MediaProviderError } from '../errors';
import { computeVideoCost } from '../catalog';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoStartRequest, VideoState } from '../types';
import { describeFailure, failureStatus, isTransientStatus, mapOpenRouterFailure, redact, sendOnce, tryJson, unreadableReply } from './common';
import { downloadToFile, OPENROUTER_VIDEO_HOSTS } from './download';

const BASE = 'https://openrouter.ai/api/v1/videos';

export async function startVideo(req: VideoStartRequest): Promise<VideoJob> {
  const { status, text } = await sendOnce(req.fetch ?? fetch, BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${req.key}`, 'Content-Type': 'application/json', 'X-Title': 'YouCoded' },
    // WHY 720p + audio: the catalog's pinned rate is the 720p-with-audio SKU, so ask for what we priced.
    body: JSON.stringify({ model: req.model, prompt: req.prompt, duration: req.durationSec, resolution: '720p', aspect_ratio: req.aspect, generate_audio: true }),
    signal: req.signal,
  }, req.key);
  const parsed = tryJson(text);
  const id = status >= 200 && status < 300 && typeof parsed?.id === 'string' && parsed.id ? parsed.id : null;
  const failed = failureStatus(status, parsed, !!id);
  if (failed !== null) throw mapOpenRouterFailure(failed, text, parsed, req.key);
  if (!id) throw unreadableReply('video job', parsed && typeof parsed === 'object' ? 'Reply held no job id' : 'Reply was not JSON', text, req.key);
  return { provider: 'openrouter', jobId: id, model: req.model, durationSec: req.durationSec };
}

const STATES: Record<string, VideoState> = {
  pending: 'queued', in_progress: 'running', completed: 'completed', failed: 'failed', cancelled: 'cancelled', expired: 'expired',
};
// WHY built from the id, never from the reply's polling_url/unsigned_urls: the key is sent with these requests.
const jobUrl = (job: VideoJob) => `${BASE}/${encodeURIComponent(job.jobId)}`;
const authHeaders = (key: string) => ({ Authorization: `Bearer ${key}` });

export async function pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> {
  let status: number; let text: string;
  try {
    ({ status, text } = await sendOnce(o.fetch ?? fetch, jobUrl(job), { method: 'GET', headers: authHeaders(o.key), signal: o.signal }, o.key));
  } catch (e) {
    // WHY not terminal: polling is free and the job is still alive; a network blip must never end it.
    if (e instanceof MediaProviderError) return { state: 'unknown', error: e.serviceDetail };
    throw e; // an abort
  }
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) {
    const detail = describeFailure(status, text, parsed, o.key);
    if (isTransientStatus(status)) return { state: 'unknown', error: detail };
    // WHY not a throw and not 'failed': a 401/404 on a free poll says nothing about whether the job was billed.
    // The runner keeps the charge pending until its poll deadline, then marks it unconfirmed (types.ts).
    return { state: 'unknown', permanent: true, error: detail };
  }
  const state = typeof parsed?.status === 'string' ? STATES[parsed.status] : undefined;
  if (!state) return { state: 'unknown', error: redact(`Unrecognised reply: ${text.slice(0, 300)}`, o.key) };
  const out: VideoPollResult = { state };
  if (typeof parsed.progress === 'number' && Number.isFinite(parsed.progress)) out.progress = parsed.progress;
  if (state === 'failed' || state === 'cancelled' || state === 'expired') {
    const err = parsed.error;
    out.error = redact(typeof err === 'string' ? err : err?.message ?? (err ? JSON.stringify(err) : parsed.status), o.key);
  }
  if (state === 'completed') {
    const cost = parsed.usage?.cost;
    if (typeof cost === 'number' && Number.isFinite(cost)) { out.costUsd = cost; out.costComputed = false; } else {
      const c = computeVideoCost(job.model, job.durationSec);
      if (c !== undefined) { out.costUsd = c; out.costComputed = true; }
    }
  }
  return out;
}

export function downloadVideo(job: VideoJob, destPath: string, o: VideoPollOptions): Promise<{ bytes: number }> {
  return downloadToFile(o.fetch ?? fetch, `${jobUrl(job)}/content?index=0`, authHeaders(o.key), destPath, o.key, o.signal, OPENROUTER_VIDEO_HOSTS);
}
