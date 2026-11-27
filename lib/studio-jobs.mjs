// Presentation only: completion always comes from the worker's persisted status.
export const PIPELINE_STAGES = [
  'Video Secured in Queue',
  'Transcribing Speech (Whisper AI)',
  'Detecting Viral Hooks & Timestamps',
  'Rendering MP4 Clips (FFmpeg)',
  'Clips Ready',
];

export function isActiveJob(job) {
  return ['pending', 'queued', 'processing'].includes(job?.status);
}

export const HISTORY_FILTERS = /** @type {const} */ (['All', 'Processing', 'Ready', 'Failed']);

/** @typedef {'upload' | 'history'} WorkspaceView */
/** @typedef {typeof HISTORY_FILTERS[number]} HistoryFilter */

/** @param {{ status: string }} job @param {WorkspaceView} view @param {HistoryFilter} [filter] */
export function isStudioJobVisible(job, view, filter = 'All') {
  if (view === 'upload' || filter === 'Processing') return isActiveJob(job);
  if (filter === 'Ready') return job.status === 'completed';
  if (filter === 'Failed') return job.status === 'failed';
  return true;
}

export function visibleJobNotice(notice, jobs) {
  const job = jobs.find((item) => item.id === notice?.jobId);
  return job && ['pending', 'queued'].includes(job.status) ? notice : null;
}

export function pipelineStage(job, processingSeconds) {
  if (job.status === 'completed') return { index: 4, real: true };
  if (job.status === 'pending' || job.status === 'queued') return { index: 0, real: true };
  if (job.status !== 'processing') return { index: -1, real: true };
  const stage = String(job.processing_stage || job.current_stage || job.stage || '').toLowerCase().replace(/[ -]+/g, '_');
  const stages = {
    queued: 0, pending: 0, downloading: 0, securing_video: 0,
    transcribing: 1, transcription: 1, whisper: 1, transcribing_speech: 1,
    analyzing: 2, analysing: 2, analysis: 2, detecting_hooks: 2, selecting_clips: 2,
    rendering: 3, ffmpeg: 3, rendering_clips: 3, uploading: 3, uploading_clips: 3,
  };
  if (Object.hasOwn(stages, stage)) return { index: stages[stage], real: true };
  return { index: Math.min(3, 1 + Math.floor(Math.max(0, processingSeconds) / 25)), real: false };
}

export function completedTransitions(previous, jobs, requested) {
  return jobs.filter((job) => job.status === 'completed' && isActiveJob({ status: previous.get(job.id) }) && requested.has(job.id));
}

const activityMessages = new Map([
  ['pending', 'Video queued'],
  ['queued', 'Video queued'],
  ['processing', 'Processing started'],
  ['completed', 'Clips ready'],
  ['failed', 'Processing failed'],
]);

export function jobActivityTransitions(previous, jobs, includeNew) {
  const events = [];
  for (const job of jobs) {
    const message = activityMessages.get(job.status);
    if (!message || (!includeNew && !previous.has(job.id))) continue;
    if (message === activityMessages.get(previous.get(job.id))) continue;
    events.push({ jobId: job.id, message });
  }
  return events;
}

export function timestamp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}
