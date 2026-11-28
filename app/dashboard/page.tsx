'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Clapperboard, CloudUpload, FileVideo, Film, Link as LinkIcon, LoaderCircle, Plus, ShieldCheck, Sparkles, X } from 'lucide-react';
import { createClient } from '@/utils/supabase/client';
import { ClipCard, type Clip } from '@/components/clip-card';
import { PipelineTracker } from '@/components/pipeline-tracker';
import { browserNotificationChange, StudioSidebar, type ActivityEntry, type CreditEntry, type HistoryEntry } from '@/components/studio-sidebar';
import { errorMessage, readResponse, StudioRequestError } from '@/lib/studio-api';
import { completedTransitions, HISTORY_FILTERS, isActiveJob, isStudioJobVisible, jobActivityTransitions, visibleJobNotice, type HistoryFilter, type WorkspaceView } from '@/lib/studio-jobs.mjs';

type Job = { id: string; video_url: string; status: string; clips?: Clip[]; created_at?: string; transcript_source?: string; error_message?: string; stage?: string; current_stage?: string; processing_stage?: string; processing_started_at?: string | null; credits_held?: number | null; framing?: string; extra_moments?: number | null };
type Notice = { jobId: string; message: string };

const statusLabels = new Map([['pending', 'Queued'], ['queued', 'Queued'], ['processing', 'Processing'], ['completed', 'Clips ready'], ['failed', 'Processing failed']]);
const jobDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function focusStudioTarget(target: HTMLElement | null) {
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'start' });
}

function historyLabel(source: string, number: string) {
  if (source === 'Uploaded video' || source === 'Video source') return `${source} ${number}`;
  try {
    const url = new URL(source);
    return decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) || url.hostname);
  } catch { return source; }
}

export default function Dashboard() {
  const [activeView, setActiveView] = useState<WorkspaceView>('upload');
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('All');
  const [focusRequest, setFocusRequest] = useState<{ id: string } | null>(null);
  const [videoUrl, setVideoUrl] = useState('');
  const [inputMode, setInputMode] = useState('upload');
  const [framing, setFraming] = useState('original');
  const [burnCaptions, setBurnCaptions] = useState(false);
  const [clipCountMode, setClipCountMode] = useState('auto');
  const [manualClipLimit, setManualClipLimit] = useState('3');
  const [priorityPrompt, setPriorityPrompt] = useState('');
  const [creditsRemaining, setCreditsRemaining] = useState<number | null>(null);
  const [creditLedger, setCreditLedger] = useState<CreditEntry[] | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const uploaded = useRef<{ file: File; path: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadPhase, setUploadPhase] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [sessionCheckNeeded, setSessionCheckNeeded] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [toast, setToast] = useState('');
  const [activity, setActivity] = useState<ActivityEntry[]>([]);
  const [selectedJob, setSelectedJob] = useState<string | null>(null);
  const [subscribed, setSubscribed] = useState<Set<string>>(new Set());
  const requestedNotifications = useRef(new Set<string>());
  const previousStatuses = useRef(new Map<string, string>());
  const loadedJobs = useRef(false);
  const activitySequence = useRef(0);
  const jobsWithActivity = useRef(new Set<string>());
  const [loading, setLoading] = useState(true);
  const mounted = useRef(false);
  const jobsRevision = useRef(0);

  const addActivity = useCallback((events: ReturnType<typeof jobActivityTransitions>) => {
    if (!events.length) return;
    const timestamp = new Date().toISOString();
    const entries = events.map((event) => {
      jobsWithActivity.current.add(event.jobId);
      return { ...event, id: ++activitySequence.current, timestamp, read: false };
    });
    setActivity((previous) => [...entries, ...previous]);
  }, []);

  const loadJobs = useCallback(async (signal: AbortSignal) => {
    const revision = jobsRevision.current;
    try {
      const data = await readResponse(await fetch('/api/jobs', { cache: 'no-store', signal }));
      if (mounted.current && !signal.aborted && revision === jobsRevision.current) {
        const nextJobs: Job[] = data.jobs || [];
        addActivity(jobActivityTransitions(previousStatuses.current, nextJobs, loadedJobs.current));
        loadedJobs.current = true;
        const completed = completedTransitions(previousStatuses.current, nextJobs, requestedNotifications.current);
        for (const job of completed) {
          setToast('Your clips are ready. Open History to preview and download them.');
          try {
            if ('Notification' in window && Notification.permission === 'granted') {
              new Notification('Your ToolStack clips are ready!', { body: 'Your video has finished processing. Open your studio to preview and download your MP4 clips.', tag: 'clip-job-' + job.id });
            }
          } catch { /* The in-app completion toast remains available. */ }
        }
        let subscriptionsChanged = false;
        for (const job of nextJobs) {
          if (!isActiveJob(job) && requestedNotifications.current.delete(job.id)) subscriptionsChanged = true;
        }
        if (subscriptionsChanged) setSubscribed(new Set(requestedNotifications.current));
        previousStatuses.current = new Map(nextJobs.map((job) => [job.id, job.status]));
        setJobs(nextJobs);
        setCreditsRemaining(data.creditsRemaining ?? null);
        setCreditLedger(data.creditLedger ?? null);
        setPollError('');
        setSessionCheckNeeded(false);
      }
    } catch (err) {
      if (mounted.current && (!signal.aborted || signal.reason?.name === 'TimeoutError')) {
        setSessionCheckNeeded(err instanceof StudioRequestError && err.status === 401);
        setPollError(signal.reason?.name === 'TimeoutError' ? 'Loading jobs timed out.' : errorMessage(err));
      }
    } finally {
      if (mounted.current && (!signal.aborted || signal.reason?.name === 'TimeoutError')) setLoading(false);
    }
  }, [addActivity]);

  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await loadJobs(AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
      if (!stopped) timer = setTimeout(poll, 5000);
    }
    poll();
    return () => { stopped = true; mounted.current = false; controller.abort(); clearTimeout(timer); };
  }, [loadJobs]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 8000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (focusRequest) focusStudioTarget(document.getElementById(focusRequest.id));
  }, [focusRequest]);

  function openView(view: WorkspaceView) {
    setActiveView(view);
    setSelectedJob(null);
    setFocusRequest({ id: view === 'upload' ? 'studio-upload-title' : 'studio-jobs-title' });
  }

  function openJob(id: string) {
    const job = jobs.find((item) => item.id === id);
    if (!job) return;
    if (!isStudioJobVisible(job, 'history', historyFilter)) setHistoryFilter('All');
    setActiveView('history');
    setSelectedJob(id);
    setFocusRequest({ id: `studio-job-${id}` });
  }

  function chooseFile(file: File | null) {
    uploaded.current = null;
    setError('');
    if (file && (file.size <= 0 || file.size > 100 * 1024 * 1024 || !file.name.toLowerCase().endsWith('.mp4'))) {
      setVideoFile(null);
      if (fileInput.current) fileInput.current.value = '';
      setError('Choose an MP4 up to 100 MB.');
      return;
    }
    setVideoFile(file);
  }

  async function handleGenerate(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    setNotice(null);
    setUploadPhase('Preparing your video…');
    try {
      if (creditsRemaining === 0) throw new Error('You have no credits remaining. Video processing requires 1 credit per started minute.');
      let body: { videoUrl: string } | { uploadPath: string } = { videoUrl: videoUrl.trim() };
      if (inputMode === 'upload') {
        if (!videoFile || videoFile.size <= 0 || videoFile.size > 100 * 1024 * 1024 || !videoFile.name.toLowerCase().endsWith('.mp4')) throw new Error('Choose an MP4 up to 100 MB.');
        if (!uploaded.current || uploaded.current.file !== videoFile) {
          setUploadPhase('Uploading your MP4 to private storage…');
          const prepared = await readResponse(await fetch('/api/uploads', {
            signal: AbortSignal.timeout(15000), method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contentType: 'video/mp4', size: videoFile.size }),
          }));
          const { error: uploadError } = await createClient().storage.from(prepared.bucket)
            .uploadToSignedUrl(prepared.path, prepared.token, videoFile.slice(0, videoFile.size, 'video/mp4'), { contentType: 'video/mp4' });
          if (uploadError) throw new Error('Video upload failed. Please try again.');
          uploaded.current = { file: videoFile, path: prepared.path };
        }
        body = { uploadPath: uploaded.current.path };
        setUploadPhase('Video uploaded. Submitting for duration check…');
      } else setUploadPhase('Submitting your video URL…');
      const data = await readResponse(await fetch('/api/generate', {
        signal: AbortSignal.timeout(20000), method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, framing, burnCaptions, priorityPrompt,
          clipLimit: clipCountMode === 'manual' ? Number(manualClipLimit) : null }),
      }));
      // A poll can see the new job while the submit response is still waiting on worker dispatch.
      if (!jobsWithActivity.current.has(data.job.id)) {
        const status = previousStatuses.current.get(data.job.id) ?? data.job.status;
        addActivity(jobActivityTransitions(new Map(), [{ id: data.job.id, status }], true));
      }
      if (!previousStatuses.current.has(data.job.id)) {
        jobsRevision.current += 1;
        previousStatuses.current.set(data.job.id, data.job.status);
        setJobs((previous) => [data.job, ...previous]);
      }
      setVideoUrl('');
      setVideoFile(null);
      uploaded.current = null;
      if (fileInput.current) fileInput.current.value = '';
      setNotice({ jobId: data.job.id, message: 'Video submitted. The worker will check its duration and available credits before processing.' });
    } catch (err) {
      setNotice(null);
      setError(errorMessage(err));
      if (err instanceof StudioRequestError && err.status === 401) setSessionCheckNeeded(true);
    } finally { setSubmitting(false); setUploadPhase(''); }
  }

  async function toggleNotification(jobId: string) {
    const requested = requestedNotifications.current;
    if (requested.delete(jobId)) {
      setSubscribed(new Set(requested));
      setToast('Completion alerts turned off for this job.');
      return;
    }
    if (!isActiveJob({ status: previousStatuses.current.get(jobId) })) return;

    requested.add(jobId);
    setSubscribed(new Set(requested));
    setToast('We’ll let you know here when your clips are ready. Keep this tab open for the alert.');
    try {
      if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
    } catch { /* The in-app alert works without browser notification permission. */ }
    finally { window.dispatchEvent(new Event(browserNotificationChange)); }
  }

  async function signOut() {
    setSigningOut(true);
    setSignOutError('');
    try {
      const { error } = await createClient().auth.signOut({ scope: 'local' });
      if (error) throw error;
      window.location.replace('/login');
    } catch { setSignOutError('Unable to sign out. Please try again.'); setSigningOut(false); }
  }

  const queueNotice = visibleJobNotice(notice, jobs);
  const creations = jobs.map((job, index) => {
    const clips = (Array.isArray(job.clips) ? job.clips : []).filter((clip) => clip.object_path);
    const date = Date.parse(job.created_at || '');
    const number = String(jobs.length - index).padStart(2, '0');
    const source = job.video_url?.includes('/storage/v1/object/') ? 'Uploaded video' : job.video_url || 'Video source';
    const history: HistoryEntry = {
      id: job.id,
      label: historyLabel(source, number),
      createdAt: job.created_at,
      dateLabel: Number.isFinite(date) ? jobDate.format(date) : 'Date unavailable',
      status: job.status,
      statusLabel: statusLabels.get(job.status) || job.status,
      statusClass: job.status === 'completed' ? 'complete' : job.status === 'failed' ? 'failed' : '',
      clipCount: clips.length,
    };
    return { job, clips, history, number, source };
  });
  const activeCount = jobs.filter(isActiveJob).length;
  const readyCount = creations.reduce((sum, { history }) => sum + (history.status === 'completed' ? history.clipCount : 0), 0);
  const visibleCreations = creations.filter(({ job }) => isStudioJobVisible(job, activeView, historyFilter));
  const sourceSelected = inputMode === 'upload' ? !!videoFile : !!videoUrl.trim();

  return <div className="studio-shell">
    <a className="skip-link" href="#studio-main">Skip to studio</a>
    <StudioSidebar
      creditsRemaining={creditsRemaining}
      creditLedger={creditLedger}
      history={creations.map(({ history }) => history)}
      loading={loading}
      activity={activity}
      activeView={activeView}
      selectedJob={selectedJob}
      signingOut={signingOut}
      signOutError={signOutError}
      onNewUpload={() => openView('upload')}
      onHistory={() => openView('history')}
      onSelectJob={openJob}
      onRead={(id) => setActivity((previous) => previous.map((event) => !event.read && (id === undefined || id === event.id) ? { ...event, read: true } : event))}
      onSignOut={signOut}
    />
    <main id="studio-main" className="dashboard-main section-shell" tabIndex={-1}>
      <div className="dashboard-heading">
        <div><span className="eyebrow accent">LET’S MAKE SOMETHING WORTH SHARING</span><h1>Your creator studio<span>.</span></h1><p>Big ideas in. Great clips out.</p></div>
        <div className="studio-stats">
          <div><strong>{loading ? '—' : String(activeCount).padStart(2, '0')}</strong><span>In the pipeline</span></div>
          {activeView === 'history' && <div className="studio-ready-count"><strong>{loading ? '—' : String(readyCount).padStart(2, '0')}</strong><span>Clips ready</span></div>}
        </div>
      </div>
      {activeView === 'upload' && <form onSubmit={handleGenerate} className="upload-studio" aria-busy={submitting}>
        <div className="upload-heading"><div className="upload-title"><span className="studio-icon"><CloudUpload size={24} /></span><div><h2 id="studio-upload-title" tabIndex={-1}>Upload studio</h2><p>Your next great clip starts here.</p></div></div></div>
        <div className="upload-body"><div className="upload-source"><div className="segmented-control" aria-label="Video source"><button type="button" disabled={submitting} aria-pressed={inputMode === 'upload'} className={inputMode === 'upload' ? 'selected' : ''} onClick={() => setInputMode('upload')}><CloudUpload size={16} /> Upload MP4</button><button type="button" disabled={submitting} aria-pressed={inputMode === 'url'} className={inputMode === 'url' ? 'selected' : ''} onClick={() => setInputMode('url')}><LinkIcon size={16} /> Video URL</button></div>
          {inputMode === 'upload' ? <div className={`drop-zone ${dragging ? 'dragging' : ''} ${videoFile ? 'has-file' : ''}`} onDragOver={(event) => { event.preventDefault(); if (!submitting) setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={(event) => { event.preventDefault(); setDragging(false); if (!submitting) chooseFile(event.dataTransfer.files[0] || null); }}>
            <input ref={fileInput} id="video-file" type="file" aria-label="Choose an MP4 file" tabIndex={-1} accept="video/mp4,.mp4" disabled={submitting} onChange={(event) => chooseFile(event.target.files?.[0] || null)} className="visually-hidden" />
            {videoFile ? <><span className="drop-icon selected-file-icon"><FileVideo size={26} /></span><div className="selected-file"><strong>{videoFile.name}</strong><span>{(videoFile.size / 1024 / 1024).toFixed(1)} MB · MP4 · Ready to upload <Check size={12} /></span></div><button type="button" className="remove-file" disabled={submitting} aria-label="Remove selected file" onClick={() => { chooseFile(null); if (fileInput.current) fileInput.current.value = ''; }}><X size={17} /></button></> : <><span className="drop-icon"><Plus size={27} /></span><strong>Drop your video here</strong><span>or <button type="button" disabled={submitting} onClick={() => fileInput.current?.click()}>browse files</button></span><small>MP4 · up to 100 MB · up to 30 min</small></>}
          </div> : <div className="url-source field"><label htmlFor="video-url">YouTube or direct video URL</label><div className="url-input"><LinkIcon size={18} /><input id="video-url" type="url" required disabled={submitting} maxLength={4096} value={videoUrl} onChange={(event) => setVideoUrl(event.target.value)} placeholder="https://example.com/video.mp4" /></div><p>Use a public YouTube video or a direct file link. Up to 256 MB and 30 min.</p></div>}
          {sourceSelected && <fieldset className="studio-clip-settings" disabled={submitting}>
            <legend>Clip settings</legend>
            <div className="field"><label htmlFor="clip-framing">Clip framing</label>
              <select id="clip-framing" value={framing} onChange={(event) => setFraming(event.target.value)}>
                <option value="original">Original</option>
                <option value="smart_crop">9:16 Smart Crop</option>
                <option value="blur_backdrop">9:16 Blur Backdrop</option>
              </select>
              {framing === 'smart_crop' && <p>Trims detected black bars and center-crops to 1080 × 1920.</p>}
              {framing === 'blur_backdrop' && <p>Centers the full video on a blurred vertical background.</p>}
            </div>
            <div className="field"><label htmlFor="burn-captions">Burned-in captions</label>
              <select id="burn-captions" value={burnCaptions ? 'on' : 'off'} onChange={(event) => setBurnCaptions(event.target.value === 'on')}>
                <option value="off">Off</option><option value="on">On</option>
              </select>
            </div>
            <div className="field"><label htmlFor="clip-count-mode">Clip count</label>
              <select id="clip-count-mode" value={clipCountMode} onChange={(event) => setClipCountMode(event.target.value)}>
                <option value="auto">AI Auto-Detect</option><option value="manual">Manual cap</option>
              </select>
            </div>
            {clipCountMode === 'manual' && <div className="field"><label htmlFor="clip-limit">Maximum clips</label>
              <input id="clip-limit" type="number" min={1} max={30} required value={manualClipLimit} onChange={(event) => setManualClipLimit(event.target.value)} />
            </div>}
            <div className="field studio-priority"><label htmlFor="clip-priority">Moments to prioritize <small>Optional</small></label>
              <textarea id="clip-priority" rows={2} maxLength={500} value={priorityPrompt} onChange={(event) => setPriorityPrompt(event.target.value)} placeholder="Try a topic, emotional hook, or timestamp" />
            </div>
            <p aria-live="polite">{creditsRemaining === null ? 'Credits unavailable' : `${creditsRemaining} ${creditsRemaining === 1 ? 'credit' : 'credits'} remaining`}. Each started minute uses 1 credit.</p>
          </fieldset>}
        </div><div className="upload-info"><span className="eyebrow accent">YOUR CONTENT, REIMAGINED</span><h3>One video.<br /><span>More possibilities.</span></h3><p>AI finds the hooks. FFmpeg makes the cuts. You pick your next post.</p><button type="submit" disabled={submitting || !sourceSelected} className="button button-primary">{submitting ? <LoaderCircle className="spin" size={17} /> : <Sparkles size={17} />}{submitting ? 'Creating your job…' : 'Generate clips'}{!submitting && <ArrowRight size={16} />}</button><small><ShieldCheck size={13} /> Use a video you have permission to process.</small></div></div>
        {submitting && <div className="upload-feedback" role="status"><LoaderCircle className="spin" size={16} /><span>{uploadPhase}</span><div className="indeterminate-progress"><i /></div></div>}
      </form>}
      {activeView === 'upload' && error && <p role="alert" className="alert alert-error">{error}</p>}
      {pollError && <p role="alert" className="alert alert-error">{pollError} Retrying automatically.</p>}
      {sessionCheckNeeded && <button type="button" className="button button-outline button-small" onClick={() => window.location.reload()}>Check sign-in</button>}
      {(activeView === 'history' || visibleCreations.length > 0) && <section className="jobs-section" aria-labelledby="studio-jobs-title">
        <div className="jobs-heading">
          <h2 id="studio-jobs-title" tabIndex={-1}>{activeView === 'history' ? 'History' : 'In the pipeline'} <span>{visibleCreations.length}</span></h2>
          <span><span className="live-dot" /> AUTO-UPDATING</span>
        </div>
        {activeView === 'history' && <div className="segmented-control studio-history-filters" role="group" aria-label="Filter jobs by status">
          {HISTORY_FILTERS.map((filter) => <button type="button" key={filter} aria-pressed={historyFilter === filter} className={historyFilter === filter ? 'selected' : ''} onClick={() => { setHistoryFilter(filter); setSelectedJob(null); }}>{filter}</button>)}
        </div>}
        {loading && <div className="studio-empty" role="status"><LoaderCircle className="spin" size={26} /><p>Loading your studio…</p></div>}
        {!loading && !pollError && !visibleCreations.length && <div className="studio-empty">
          <span className="empty-icon"><Clapperboard size={31} /></span>
          <h3>{historyFilter === 'All' ? 'No videos yet' : `No ${historyFilter.toLowerCase()} jobs`}</h3>
          {!jobs.length && <button type="button" className="button button-outline button-small" onClick={() => openView('upload')}><Plus size={15} /> New upload</button>}
        </div>}
        {visibleCreations.map(({ job, clips, history, number, source }) => {
          return <section key={job.id} id={`studio-job-${job.id}`} tabIndex={-1} className="job-card" data-highlighted={selectedJob === job.id || undefined} aria-labelledby={`studio-video-${job.id}`}>
            <div className="job-heading"><span className="job-icon"><Film size={19} /></span><div className="job-source"><span className="eyebrow" id={`studio-video-${job.id}`}>VIDEO {number}{history.createdAt && ` · ${history.dateLabel}`}</span><h3 title={source}>{source}</h3></div><span role="status" className={`job-status ${history.statusClass}`}>{job.status === 'completed' ? <Check size={14} /> : job.status === 'failed' ? <X size={14} /> : <span className="live-dot" />}{history.statusLabel}</span></div>
            {queueNotice?.jobId === job.id && <p role="status" className="job-notice">{queueNotice.message}</p>}
            {isActiveJob(job) && <PipelineTracker key={`${job.id}-${job.status}`} job={job} subscribed={subscribed.has(job.id)} onToggleNotification={() => toggleNotification(job.id)} />}
            {job.status === 'failed' && <p role="alert" className="alert alert-error job-error">{job.error_message || 'Unable to process this video. Check the URL and try again.'}</p>}
            {job.status === 'completed' && !!job.extra_moments && <p role="status" className="job-notice">Generated {clips.length} {clips.length === 1 ? 'clip' : 'clips'} · {job.extra_moments} more strong {job.extra_moments === 1 ? 'moment' : 'moments'} detected. Use AI Auto-Detect or a higher cap and enough credits to generate more.</p>}
            {job.status === 'completed' && <div className="job-results"><div className="results-heading"><span><Sparkles size={15} /> {clips.length} {clips.length === 1 ? 'clip' : 'clips'} ready for their next chapter</span><p>{job.transcript_source === 'whisper' ? 'Selected from a timed speech transcript' : job.transcript_source === 'preview' ? 'Automatic preview clips' : 'Video processed'}</p></div><div className="clips-grid">{clips.map((clip) => <ClipCard key={clip.clip_number} jobId={job.id} clip={clip} />)}</div>{!clips.length && <p className="alert">No downloadable clips were returned for this job.</p>}</div>}
          </section>;
        })}
      </section>}
      <footer className="dashboard-footer"><Sparkles size={13} /> Made for the moments worth sharing.</footer>
    </main>
    {toast && <div role="status" className="studio-toast"><Sparkles size={17} /><p>{toast}</p><button type="button" aria-label="Dismiss notification" onClick={() => setToast('')}><X size={17} /></button></div>}
  </div>;
}
