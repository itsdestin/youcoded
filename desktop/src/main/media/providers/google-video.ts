// Google video via Gemini Omni (aistudio.google.com/docs/omni; Veo is shut down). Synchronous Interactions call with
// delivery:'uri' (needs store=true). The file link is guaranteed only in the creation reply, so it is kept as `videoUri`; poll
// the file until ACTIVE, then download files/{id}:download?alt=media.
import { MediaProviderError } from '../errors';
import { computeVideoCost } from '../catalog';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoStartRequest } from '../types';
import { describeFailure, failureStatus, fromBase64, isTransientStatus, mapGoogleFailure, redact, sendOnce, tryJson, unreadableReply } from './common';
import { downloadToFile, GOOGLE_VIDEO_HOSTS } from './download';
import { rename, rm, writeFile } from 'node:fs/promises';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const INTERACTIONS = `${BASE}/interactions`;
const headers = (key: string) => ({ 'x-goog-api-key': key });
const describeErrors = (parsed: any, key: string) => redact(parsed?.errors ? `errors: ${JSON.stringify(parsed.errors)}`.slice(0, 600) : `status: ${parsed?.status ?? 'none'}`, key);

function findVideo(parsed: any): { uri?: string; data?: string } | null {
  let found: { uri?: string; data?: string } | null = null;
  for (const step of Array.isArray(parsed?.steps) ? parsed.steps : []) {
    for (const c of Array.isArray(step?.content) ? step.content : []) {
      if (c?.type === 'video') found = { uri: typeof c.uri === 'string' ? c.uri : undefined, data: typeof c.data === 'string' ? c.data : undefined };
    }
  }
  return found;
}
const fileId = (uri: string): string | undefined => /\/files\/([^/:?]+)/.exec(uri)?.[1];

export async function startVideo(req: VideoStartRequest): Promise<VideoJob> {
  const { status, text } = await sendOnce(req.fetch ?? fetch, INTERACTIONS, {
    method: 'POST',
    headers: { ...headers(req.key), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: req.model, input: req.prompt,
      // PRIVACY: the link needs a stored interaction, so Google keeps the prompt and clip.
      background: false, stream: false, store: true,
      // 720p is the priced rate.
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
  const uri = findVideo(parsed)?.uri;
  return { provider: 'google', jobId: id, model: req.model, durationSec: req.durationSec, ...(uri ? { videoUri: uri } : {}) };
}

const jobUrl = (job: VideoJob) => `${INTERACTIONS}/${encodeURIComponent(job.jobId)}`;

function completed(job: VideoJob): VideoPollResult {
  const c = computeVideoCost(job.model, job.durationSec);
  // No dollars in the reply; Google's rate is "about".
  return { state: 'completed', ...(c !== undefined ? { costUsd: c, costComputed: true, approximate: true } : {}) };
}

export async function pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> {
  // With a file link the file's state is the truth.
  const id = job.videoUri ? fileId(job.videoUri) : undefined;
  const url = id ? `${BASE}/files/${encodeURIComponent(id)}` : jobUrl(job);
  let status: number; let text: string;
  try {
    ({ status, text } = await sendOnce(o.fetch ?? fetch, url, { method: 'GET', headers: headers(o.key), signal: o.signal }, o.key));
  } catch (e) {
    if (e instanceof MediaProviderError) return { state: 'unknown', error: e.serviceDetail }; // free poll: not terminal
    throw e;
  }
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) {
    const detail = describeFailure(status, text, parsed, o.key);
    if (isTransientStatus(status)) return { state: 'unknown', error: detail };
    return { state: 'unknown', permanent: true, error: detail }; // see types.ts: never a verdict on the money
  }
  if (id) {
    switch (parsed?.state) {
      case 'ACTIVE': return completed(job);
      case 'PROCESSING': return { state: 'running' };
      case 'FAILED': return { state: 'failed', error: redact(`File failed: ${JSON.stringify(parsed?.error ?? parsed?.state).slice(0, 400)}`, o.key) };
      default: return { state: 'unknown', error: redact(`Unrecognised file state: ${text.slice(0, 300)}`, o.key) };
    }
  }
  switch (parsed?.status) {
    case 'in_progress': return { state: 'running' };
    case 'completed': return completed(job);
    case 'failed': return { state: 'failed', error: describeErrors(parsed, o.key) };
    case 'cancelled': return { state: 'cancelled', error: describeErrors(parsed, o.key) };
    default: return { state: 'unknown', error: redact(`Unrecognised reply: ${text.slice(0, 300)}`, o.key) };
  }
}

export async function downloadVideo(job: VideoJob, destPath: string, o: VideoPollOptions): Promise<{ bytes: number }> {
  const f = o.fetch ?? fetch;
  if (job.videoUri) return downloadToFile(f, job.videoUri, headers(o.key), destPath, o.key, o.signal, GOOGLE_VIDEO_HOSTS);

  // No link: the GET returns the clip inline as base64, held in memory once. Small (<4 MB) and not the normal path.
  const { status, text } = await sendOnce(f, jobUrl(job), { method: 'GET', headers: headers(o.key), signal: o.signal }, o.key);
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) throw new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, describeFailure(status, text, parsed, o.key));
  const video = findVideo(parsed);
  const bytes = fromBase64(video?.data);
  if (!bytes) throw new MediaProviderError('unknown', 'The finished video had no download link or data.', redact(`status: ${parsed?.status ?? 'none'}; reply began: ${text.slice(0, 300)}`, o.key));
  // `destPath` already exists (the poller's placeholder), so write beside it and rename over, as downloadToFile does.
  const part = `${destPath}.part`;
  await rm(part, { force: true });
  try {
    await writeFile(part, bytes, { flag: 'wx' });
    await rename(part, destPath);
  } catch (e) {
    await rm(part, { force: true }).catch(() => {}); // benign: deleting a half-written file; a leftover is harmless
    throw e;
  }
  return { bytes: bytes.length };
}
