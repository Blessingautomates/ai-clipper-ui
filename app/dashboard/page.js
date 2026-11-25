"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Download, Scissors, Sparkles } from 'lucide-react';
import { createClient } from '@/utils/supabase/client';

async function readResponse(response) {
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(response.status === 401 ? 'Please sign in to continue.' : data.error || 'Request failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

function timestamp(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
}

function ClipCard({ jobId, clip }) {
  const [playback, setPlayback] = useState('');
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const endpoint = '/api/jobs/' + jobId + '/clips/' + clip.clip_number;

  const openClip = async (download = false) => {
    setOpening(true);
    setError('');
    try {
      const data = await readResponse(await fetch(endpoint + (download ? '?download=1' : ''), { cache: 'no-store', signal: AbortSignal.timeout(15000) }));
      if (download) {
        const anchor = document.createElement('a');
        anchor.href = data.url;
        anchor.download = 'clip-' + clip.clip_number + '.mp4';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } else {
        setPlayback(data.url);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setOpening(false);
    }
  };

  return (
    <article className="rounded-2xl border border-slate-800 bg-[#0F131C] p-4 space-y-3">
      <h3 className="font-semibold">{clip.title}</h3>
      {playback ? (
        <video src={playback} controls playsInline preload="metadata"
          className="aspect-video w-full rounded-lg bg-black" onError={() => {
            setPlayback('');
            setError('Playback link expired or unavailable. Click Play to get a fresh link.');
          }} />
      ) : <button type="button" onClick={() => openClip()} disabled={opening}
        className="aspect-video w-full rounded-lg bg-black text-blue-400">{opening ? 'Opening…' : 'Play clip'}</button>}
      <p className="text-xs text-slate-400">{Math.round(clip.duration_seconds)} seconds · MP4 · {clip.width} × {clip.height}</p>
      <p className="text-xs text-slate-400">Source: {timestamp(clip.start_time)}–{timestamp(clip.end_time)}</p>
      {clip.selection_source === 'preview' ? <p className="text-xs text-slate-400">Preview selection · automatic timestamps</p>
        : <>
          <p className="text-sm text-blue-400">AI selection{Number.isFinite(clip.virality_score) && ` · Virality estimate: ${clip.virality_score}/100`}</p>
          {clip.genre_category && <p className="text-xs text-slate-400">{clip.genre_category}</p>}
          {clip.hook_sentence && <blockquote className="text-sm">“{clip.hook_sentence}”</blockquote>}
          {clip.rationale && <p className="text-sm text-slate-400">{clip.rationale}</p>}
        </>}
      {clip.suggested_caption && <p className="text-sm text-slate-400">{clip.suggested_caption}</p>}
      <button type="button" onClick={() => openClip(true)} disabled={opening}
        className="flex items-center gap-2 rounded-lg border border-slate-700 px-4 py-2 text-sm disabled:opacity-50">
        <Download size={16} /> Download MP4
      </button>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </article>
  );
}

export default function Dashboard() {
  const router = useRouter();
  const [videoUrl, setVideoUrl] = useState('');
  const [inputMode, setInputMode] = useState('url');
  const [videoFile, setVideoFile] = useState(null);
  const uploaded = useRef(null);
  const fileInput = useRef(null);
  const [submitting, setSubmitting] = useState(false);
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [signingOut, setSigningOut] = useState(false);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const mounted = useRef(false);
  const jobsRevision = useRef(0);

  const loadJobs = useCallback(async (signal) => {
    const revision = jobsRevision.current;
    try {
      const data = await readResponse(await fetch('/api/jobs', { cache: 'no-store', signal }));
      if (mounted.current && !signal.aborted && revision === jobsRevision.current) {
        setJobs(data.jobs || []);
        setPollError('');
      }
    } catch (err) {
      if (mounted.current && (!signal.aborted || signal.reason?.name === 'TimeoutError')) {
        if (err.status === 401) router.replace('/login');
        setPollError(signal.reason?.name === 'TimeoutError' ? 'Loading jobs timed out.' : err.message);
      }
    } finally {
      if (mounted.current && (!signal.aborted || signal.reason?.name === 'TimeoutError')) setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    const controller = new AbortController();
    let timer;
    async function poll() {
      await loadJobs(AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]));
      if (!stopped) timer = setTimeout(poll, 5000);
    }
    poll();
    return () => { stopped = true; mounted.current = false; controller.abort(); clearTimeout(timer); };
  }, [loadJobs]);

  async function handleGenerate(event) {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      let body = { videoUrl: videoUrl.trim() };
      if (inputMode === 'upload') {
        if (!videoFile || videoFile.size <= 0 || videoFile.size > 100 * 1024 * 1024
          || !videoFile.name.toLowerCase().endsWith('.mp4')) throw new Error('Choose an MP4 up to 100 MB.');
        if (!uploaded.current || uploaded.current.file !== videoFile) {
          setNotice('Uploading video…');
          const prepared = await readResponse(await fetch('/api/uploads', {
            signal: AbortSignal.timeout(15000),
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contentType: 'video/mp4', size: videoFile.size }),
          }));
          const { error: uploadError } = await createClient().storage.from(prepared.bucket)
            .uploadToSignedUrl(prepared.path, prepared.token, videoFile.slice(0, videoFile.size, 'video/mp4'), { contentType: 'video/mp4' });
          if (uploadError) throw new Error('Video upload failed. Please try again.');
          uploaded.current = { file: videoFile, path: prepared.path };
        }
        body = { uploadPath: uploaded.current.path };
        setNotice('Video uploaded. Queueing clips…');
      }
      const data = await readResponse(await fetch('/api/generate', {
        signal: AbortSignal.timeout(20000),
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }));
      jobsRevision.current += 1;
      setJobs((previous) => [data.job, ...previous.filter((job) => job.id !== data.job.id)]);
      setVideoUrl('');
      setVideoFile(null);
      uploaded.current = null;
      if (fileInput.current) fileInput.current.value = '';
      setNotice(data.workerDispatch === 'dispatched' ? 'Job queued. Processing will start when a worker is available.'
        : 'Job saved. Waiting for the processing worker to pick it up.');
    } catch (err) {
      setNotice('');
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  async function signOut() {
    setSigningOut(true);
    setError('');
    try {
      const { error } = await createClient().auth.signOut({ scope: 'local' });
      if (error) throw error;
      router.replace('/login');
      router.refresh();
    } catch {
      setError('Unable to sign out. Please try again.');
      setSigningOut(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#0A0D14] text-slate-100 p-4 sm:p-8">
      <div className="mx-auto max-w-6xl space-y-8">
        <div className="flex items-center justify-between border-b border-slate-800 pb-6">
          <Link href="/" className="text-2xl font-bold flex items-center gap-2"><Scissors className="text-blue-500" /> ToolStack Clipper</Link>
          <button type="button" onClick={signOut} disabled={signingOut} className="text-sm text-blue-400 disabled:opacity-50">{signingOut ? 'Signing out…' : 'Sign out'}</button>
        </div>
        <form onSubmit={handleGenerate} className="rounded-2xl border border-slate-800 bg-[#0F131C] p-6 space-y-4">
          <div className="flex gap-4">
            <label><input type="radio" name="source" checked={inputMode === 'url'} disabled={submitting} onChange={() => setInputMode('url')} /> Video URL</label>
            <label><input type="radio" name="source" checked={inputMode === 'upload'} disabled={submitting} onChange={() => setInputMode('upload')} /> Upload MP4</label>
          </div>
          <p className="text-sm text-slate-400">Use a video you have permission to process, up to 30 minutes. We’ll render up to three MP4 clips. YouTube pages are not supported.</p>
          {inputMode === 'url' ? <>
          <label htmlFor="video-url" className="block font-semibold">Direct video file URL (up to 256 MB)</label>
          <input id="video-url" type="url" required disabled={submitting} maxLength={4096} value={videoUrl}
            onChange={(event) => setVideoUrl(event.target.value)} placeholder="https://example.com/video.mp4"
            className="w-full rounded-xl border border-slate-700 bg-[#161B26] px-4 py-3" />
          </> : <>
            <label htmlFor="video-file" className="block font-semibold">MP4 file (up to 100 MB, subject to storage limits)</label>
            <input ref={fileInput} id="video-file" type="file" required accept="video/mp4,.mp4" disabled={submitting}
              onChange={(event) => { setVideoFile(event.target.files?.[0] || null); uploaded.current = null; }}
              className="w-full rounded-xl border border-slate-700 bg-[#161B26] px-4 py-3" />
          </>}
          <button type="submit" disabled={submitting} className="flex items-center gap-2 rounded-xl bg-blue-600 px-6 py-3 disabled:opacity-50">
            <Sparkles size={16} /> {submitting ? 'Queueing…' : 'Generate clips'}
          </button>
        </form>
        {error && <p role="alert" className="text-red-400">{error}</p>}
        {pollError && <p role="alert" className="text-red-400">{pollError} Retrying automatically.</p>}
        {notice && <p role="status" className="text-blue-400">{notice}</p>}
        <section className="space-y-6" aria-label="Your video jobs">
          <h2 className="text-lg font-bold">Your videos</h2>
          {loading && <p className="text-slate-400">Loading jobs…</p>}
          {!loading && !pollError && !jobs.length && <p className="text-slate-400">Submit a video to create your first clips.</p>}
          {jobs.map((job) => (
            <section key={job.id} className="space-y-3 rounded-2xl border border-slate-800 p-4">
              <p className="truncate text-sm text-slate-300">{job.video_url.includes('/storage/v1/object/') ? 'Uploaded video' : job.video_url}</p>
              <p role="status" className="text-sm text-blue-400">{({ pending: 'Queued', processing: 'Processing video…', completed: 'Clips ready', failed: 'Processing failed' })[job.status] || job.status}</p>
              {job.status === 'completed' && <p className="text-xs text-slate-400">{job.transcript_source === 'whisper' ? 'Selected from a timed speech transcript' : job.transcript_source === 'preview' ? 'Automatic preview clips' : 'Video processed'}</p>}
              {job.status === 'failed' && <p className="text-sm text-red-400">{job.error_message || 'Unable to process this video. Check the URL and try again.'}</p>}
              {job.status === 'completed' && <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                {(Array.isArray(job.clips) ? job.clips : []).filter((clip) => clip.object_path).map((clip) =>
                  <ClipCard key={clip.clip_number} jobId={job.id} clip={clip} />)}
              </div>}
            </section>
          ))}
        </section>
      </div>
    </main>
  );
}
