'use client';

import { useEffect, useState } from 'react';
import { AudioLines, Bell, Check, Cloud, Film, LoaderCircle, LockKeyhole, Sparkles } from 'lucide-react';
import { PIPELINE_STAGES, pipelineStage, timestamp } from '@/lib/studio-jobs.mjs';

type PipelineJob = { status: string; created_at?: string; processing_started_at?: string | null; stage?: string; processing_stage?: string; current_stage?: string; credits_held?: number | null };
const icons = [LockKeyhole, AudioLines, Sparkles, Film, Check];
const processingActivity = [
  ['Preparing the source video'],
  ['Preparing the audio', 'Building a timed transcript'],
  ['Looking for opening hooks', 'Matching hooks to source timestamps'],
  ['Cutting the selected clips', 'Preparing your MP4s'],
];

export function PipelineTracker({ job, subscribed, onToggleNotification }: { job: PipelineJob; subscribed: boolean; onToggleNotification: () => void }) {
  const [observedAt] = useState(() => Date.now());
  const [now, setNow] = useState(observedAt);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const createdAt = Date.parse(job.created_at || '') || observedAt;
  const startedAt = Date.parse(job.processing_started_at || '') || observedAt;
  const elapsed = Math.max(0, (now - createdAt) / 1000);
  const processingSeconds = Math.max(0, (now - startedAt) / 1000);
  const queued = job.status === 'pending' || job.status === 'queued';
  const checking = !queued && job.credits_held === null;
  const stage = checking ? { index: 0, real: true } : pipelineStage(job, processingSeconds);
  const activity = processingActivity[stage.index];
  const activityLabel = queued ? 'Your video is queued for a worker.' : checking ? 'Checking video duration and available credits' : stage.real ? PIPELINE_STAGES[stage.index] : activity[Math.floor(processingSeconds / 8) % activity.length];

  return <div className="pipeline">
    <div className="pipeline-heading"><span><span className="live-dot" /> LIVE PIPELINE</span><span className="pipeline-time"><LoaderCircle size={13} className="spin" /> <time aria-label="Elapsed time">{timestamp(elapsed)}</time> elapsed</span></div>
    <ol className="pipeline-steps">{PIPELINE_STAGES.map((label, index) => {
      const Icon = icons[index];
      const active = stage.index === index;
      const done = index < stage.index && (stage.real || index === 0);
      return <li key={label} className={`${active ? 'active' : ''} ${done ? 'done' : ''} ${index < stage.index && !done ? 'visited' : ''}`} aria-current={active ? 'step' : undefined}>
        <span className="pipeline-node">{active ? <LoaderCircle size={20} className="spin" /> : done ? <Check size={19} /> : <Icon size={19} />}</span><span><small>0{index + 1}</small><strong>{label}</strong></span>
      </li>;
    })}</ol>
    <div className="pipeline-activity">
      <div className={`equalizer ${queued ? 'waiting' : ''}`} aria-hidden="true">{Array.from({ length: 22 }, (_, i) => <i key={i} style={{ animationDelay: `${i * -0.13}s` }} />)}</div>
      <div>
        <strong key={activityLabel} className="animate-enter">{activityLabel}</strong>
        <p>{queued ? 'Video checks start when a worker is available.' : stage.real ? 'Current worker stage' : 'Estimated stage. We’ll update this card when your clips are ready.'}</p>
      </div>
      <span className="processing-pill">{queued ? 'Queued' : checking ? 'Checking video' : 'Processing'}</span>
    </div>
    <div className="pipeline-cloud">
      <p><Cloud size={17} /> Your video processes in the cloud. You can check back anytime.</p>
      <button type="button" className="button button-outline button-small" onClick={onToggleNotification} aria-pressed={subscribed}>
        {subscribed ? <Check size={14} /> : <Bell size={14} />} Notify me when ready
      </button>
    </div>
  </div>;
}
