// OpenRouter video jobs: POST /videos (the ONE paid call), free polling, /content download. completed, failed, cancelled and
// expired are terminal. openrouter.ai/docs/guides/overview/multimodal/video-generation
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
    // 720p with audio is the priced SKU.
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
// Security: built from the id, never the reply's URLs, since the key is sent.
const jobUrl = (job: VideoJob) => `${BASE}/${encodeURIComponent(job.jobId)}`;
const authHeaders = (key: string) => ({ Authorization: `Bearer ${key}` });

export async function pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> {
  let status: number; let text: string;
  try {
    ({ status, text } = await sendOnce(o.fetch ?? fetch, jobUrl(job), { method: 'GET', headers: authHeaders(o.key), signal: o.signal }, o.key));
  } catch (e) {
    // A network blip must never end a job.
    if (e instanceof MediaProviderError) return { state: 'unknown', error: e.serviceDetail };
    throw e; // an abort
  }
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) {
    const detail = describeFailure(status, text, parsed, o.key);
    if (isTransientStatus(status)) return { state: 'unknown', error: detail };
    // A 401/404 says nothing about billing, so never 'failed' (types.ts).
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
