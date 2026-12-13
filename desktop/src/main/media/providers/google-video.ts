// Google video via Gemini Omni on the Interactions API.
// Docs: https://aistudio.google.com/docs/omni (read 2026-12-13):
//  - The documented flow is SYNCHRONOUS ("set background=false ... stream=false for synchronous unary
//    generation"); the clip comes back in the creation reply. Omni is not documented as running in the
//    background, so we do not use background mode.
//  - `response_format {type:'video', delivery:'uri', aspect_ratio, resolution, duration:'8s'}` returns a
//    Google-hosted file link for clips over 4 MB; it needs store=true.
//  - "The uri field is only guaranteed to be present in the initial creation response or SSE stream"; a later
//    GET /v1beta/interactions/{id} returns the clip INLINE as base64 `data` instead. So the creation reply's
//    link is captured into the job (`videoUri`).
//  - The linked file is polled until state ACTIVE (FAILED = generation failed), then downloaded from
//    files/{id}:download?alt=media.
// WHY Omni and not Veo: https://aistudio.google.com/docs/video says the Gemini API's Veo models were shut down
// 2026-10-22 and points to gemini-omni-1.2-flash.
import { MediaProviderError } from '../errors';
import { computeVideoCost } from '../catalog';
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoStartRequest } from '../types';
import { describeFailure, failureStatus, fromBase64, isTransientStatus, mapGoogleFailure, redact, sendOnce, tryJson, unreadableReply } from './common';
import { downloadToFile, GOOGLE_VIDEO_HOSTS } from './download';
import { writeFile } from 'node:fs/promises';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const INTERACTIONS = `${BASE}/interactions`;
const headers = (key: string) => ({ 'x-goog-api-key': key });
const describeErrors = (parsed: any, key: string) => redact(parsed?.errors ? `errors: ${JSON.stringify(parsed.errors)}`.slice(0, 600) : `status: ${parsed?.status ?? 'none'}`, key);

/** The video part of an interaction reply, if any. */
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
      // WHY store:true (PRIVACY NOTE): the file link only works for a stored interaction, so Google keeps this
      // prompt and clip on its side for its own retention period, unlike speech, which sends store:false.
      background: false, stream: false, store: true,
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
  const uri = findVideo(parsed)?.uri;
  return { provider: 'google', jobId: id, model: req.model, durationSec: req.durationSec, ...(uri ? { videoUri: uri } : {}) };
}

const jobUrl = (job: VideoJob) => `${INTERACTIONS}/${encodeURIComponent(job.jobId)}`;

function completed(job: VideoJob): VideoPollResult {
  const c = computeVideoCost(job.model, job.durationSec);
  // WHY computed + approximate: the reply carries no dollars, and the page's rate is "about $0.07/s".
  return { state: 'completed', ...(c !== undefined ? { costUsd: c, costComputed: true, approximate: true } : {}) };
}

export async function pollVideo(job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> {
  // With a file link the FILE's state is the truth (ACTIVE = downloadable); otherwise the interaction's.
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

  // No file link was captured (the reply came back without one). The documented GET then returns the clip
  // INLINE as base64 inside one JSON reply. LEAST-BAD FALLBACK: the JSON reply cannot be streamed apart, so the
  // whole clip is held in memory once (the reply text, then the decoded bytes) before one async write. The
  // service says inline delivery is for clips under ~4 MB, so this stays small; it is never the normal path.
  const { status, text } = await sendOnce(f, jobUrl(job), { method: 'GET', headers: headers(o.key), signal: o.signal }, o.key);
  const parsed = tryJson(text);
  if (status < 200 || status >= 300) throw new MediaProviderError('unknown', `The service returned an error (HTTP ${status}).`, describeFailure(status, text, parsed, o.key));
  const video = findVideo(parsed);
  const bytes = fromBase64(video?.data);
  if (!bytes) throw new MediaProviderError('unknown', 'The finished video had no download link or data.', redact(`status: ${parsed?.status ?? 'none'}; reply began: ${text.slice(0, 300)}`, o.key));
  await writeFile(destPath, bytes, { flag: 'wx' });
  return { bytes: bytes.length };
}
