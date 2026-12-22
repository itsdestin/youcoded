// One entry point per video step, picking the service by the job's/request's provider.
// startVideo is the ONE paid call (never retried); pollVideo is free; downloadVideo streams to disk.
import type { VideoJob, VideoPollOptions, VideoPollResult, VideoProvider, VideoStartRequest } from '../types';
import { downloadVideo as gDownload, pollVideo as gPoll, startVideo as gStart } from './google-video';
import { downloadVideo as orDownload, pollVideo as orPoll, startVideo as orStart } from './openrouter-video';

export const startVideo = (req: VideoStartRequest & { provider: VideoProvider }): Promise<VideoJob> => (req.provider === 'google' ? gStart(req) : orStart(req));
export const pollVideo = (job: VideoJob, o: VideoPollOptions): Promise<VideoPollResult> => (job.provider === 'google' ? gPoll(job, o) : orPoll(job, o));
export const downloadVideo = (job: VideoJob, destPath: string, o: VideoPollOptions): Promise<{ bytes: number }> => (job.provider === 'google' ? gDownload(job, destPath, o) : orDownload(job, destPath, o));
