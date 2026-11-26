'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Download, Film, LoaderCircle, Play, Sparkles } from 'lucide-react';
import { errorMessage, readResponse } from '@/lib/studio-api';
import { timestamp } from '@/lib/studio-jobs.mjs';

export type Clip = {
  clip_number: number; title: string; duration_seconds: number; width: number; height: number;
  start_time: number; end_time: number; object_path?: string; selection_source?: string;
  virality_score?: number; genre_category?: string; hook_sentence?: string; rationale?: string; suggested_caption?: string;
};

export function ClipCard({ jobId, clip }: { jobId: string; clip: Clip }) {
  const [playback, setPlayback] = useState('');
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const [copied, setCopied] = useState(false);
  const endpoint = '/api/jobs/' + jobId + '/clips/' + clip.clip_number;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function openClip(download = false) {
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
      } else setPlayback(data.url);
    } catch (err) { setError(errorMessage(err)); }
    finally { setOpening(false); }
  }

  async function copyHook() {
    setError('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Copy isn’t available in this browser. Select the hook text to copy it.');
      await navigator.clipboard.writeText(clip.hook_sentence || '');
      setCopied(true);
    } catch { setError('Couldn’t copy automatically. Select the hook text to copy it.'); }
  }

  return <article className="clip-card animate-enter">
    <div className="clip-card-top"><span className="clip-number">CLIP 0{clip.clip_number}</span>{clip.selection_source !== 'preview' && Number.isFinite(clip.virality_score) ? <span className="score-badge" title="AI virality estimate, not a guarantee of performance"><Sparkles size={12} /><strong>{clip.virality_score}</strong><span>/100</span></span> : <span className="preview-selection">Preview selection</span>}</div>
    <h3>{clip.title || `Clip ${clip.clip_number}`}</h3>
    <div className="clip-player">{playback ? <video src={playback} controls playsInline preload="metadata" aria-label={`Preview ${clip.title}`} onError={() => { setPlayback(''); setError('Playback link expired or unavailable. Click Play to get a fresh link.'); }} /> : <button type="button" onClick={() => openClip()} disabled={opening} className="clip-play"><span>{opening ? <LoaderCircle size={23} className="spin" /> : <Play size={23} />}</span><strong>{opening ? 'Opening…' : 'Play clip'}</strong><small>Your moment, ready to preview</small><Film className="clip-player-art" size={90} aria-hidden="true" /></button>}</div>
    <div className="clip-meta"><span className="timestamp-pill">{timestamp(clip.start_time)}–{timestamp(clip.end_time)}</span><span>{Math.round(clip.duration_seconds)}s · MP4</span></div>
    <p className="clip-dimensions">Source timestamps · {clip.width} × {clip.height}</p>
    {clip.selection_source === 'preview' ? <p className="clip-rationale">Automatic timestamps · preview selection</p> : <>
      {clip.hook_sentence && <div className="clip-hook"><div><span className="eyebrow accent">THE HOOK</span><button type="button" onClick={copyHook} className="copy-hook" aria-label={`Copy hook for ${clip.title}`}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? 'Copied!' : 'Copy Hook'}</button></div><blockquote>“{clip.hook_sentence}”</blockquote><span role="status" className="visually-hidden">{copied ? 'Hook copied to clipboard.' : ''}</span></div>}
      {clip.rationale && <div className="clip-rationale"><strong><Sparkles size={13} /> Why AI picked this</strong><p>{clip.rationale}</p></div>}
      {clip.genre_category && <span className="genre-pill">{clip.genre_category}</span>}
    </>}
    {clip.suggested_caption && <p className="clip-caption">{clip.suggested_caption}</p>}
    <button type="button" onClick={() => openClip(true)} disabled={opening} className="button button-primary clip-download">{opening ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />} Download MP4</button>
    {error && <p role="alert" className="alert alert-error">{error}</p>}
  </article>;
}
